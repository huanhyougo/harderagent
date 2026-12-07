import { randomUUID } from 'node:crypto';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  PcbSnapshotSchema,
  SchematicGenerationReportSchema,
  SchematicSnapshotSchema,
  type GeneratePcbLayoutRequest,
  type GenerateSchematicRequest,
  type PcbSnapshot,
  type SchematicGenerationReport,
  type SchematicSnapshot,
} from '@harderagent/contracts';
import type { EdaBuilderProvider } from '@harderagent/eda-adapter';
import { unpackSchematic } from './schematics.js';
import { AppError, Store } from './store.js';
import type { PowerService } from './power/service.js';

export class EdaDesignService {
  private active = new Set<string>();
  private pending = new Set<Promise<unknown>>();
  private closing = false;

  constructor(
    private store: Store,
    private builder: EdaBuilderProvider,
    private power: PowerService,
    private dataDir: string,
  ) {}

  schematicReport(projectId: string): SchematicGenerationReport | null {
    this.store.project(projectId);
    return this.store.schematicGeneration(projectId);
  }

  pcbState(projectId: string): PcbSnapshot | null {
    this.store.project(projectId);
    return this.store.pcb(projectId);
  }

  generateSchematic(projectId: string, request: GenerateSchematicRequest): Promise<SchematicGenerationReport> {
    const project = this.store.project(projectId);
    if (this.closing || this.active.has(projectId)) throw new AppError(409, 'eda_build_active', '当前工程正在执行嘉立创绘图或排板操作，请稍候');
    if (project.revision !== request.baseRevision) throw new AppError(409, 'stale_revision', '需求修订已改变，请刷新后重试');
    this.active.add(projectId);
    const task = this.runSchematic(projectId, request).finally(() => {
      this.active.delete(projectId);
      this.pending.delete(task);
    });
    this.pending.add(task);
    return task;
  }

  generatePcbLayout(projectId: string, request: GeneratePcbLayoutRequest): Promise<PcbSnapshot> {
    const project = this.store.project(projectId);
    if (this.closing || this.active.has(projectId)) throw new AppError(409, 'eda_build_active', '当前工程正在执行嘉立创绘图或排板操作，请稍候');
    if (project.revision !== request.baseRevision) throw new AppError(409, 'stale_revision', '需求修订已改变，请刷新后重试');
    this.active.add(projectId);
    const task = this.runPcb(projectId, request).finally(() => {
      this.active.delete(projectId);
      this.pending.delete(task);
    });
    this.pending.add(task);
    return task;
  }

  private async runSchematic(projectId: string, request: GenerateSchematicRequest): Promise<SchematicGenerationReport> {
    const projectDir = join(this.dataDir, 'eda-projects', projectId);
    await mkdir(projectDir, { recursive: true });
    const built = await this.builder.generateSchematic(projectDir, {
      boardTitle: request.boardTitle || this.store.project(projectId).name,
      components: request.components,
    });

    const pages = unpackSchematic(built.exported);
    const capturedAt = new Date().toISOString();
    const artifactsDir = join(this.dataDir, 'artifacts');
    await mkdir(artifactsDir, { recursive: true });

    const snapshot: SchematicSnapshot = {
      id: randomUUID(),
      projectId,
      revision: request.baseRevision,
      sessionId: built.sessionId,
      hostProjectUuid: built.hostProjectUuid,
      hostProjectName: built.hostProjectName,
      requestedPageUuid: built.pageUuid,
      capturedAt,
      source: 'eda',
      checks: 'not_executed',
      focusRestored: true,
      pages: [],
    };

    const artifactEntries: { metadata: Parameters<Store['addArtifact']>[0]; file: string }[] = [];
    for (const page of pages) {
      const id = randomUUID();
      const file = `${id}.svg`;
      await writeFile(join(artifactsDir, file), page.svg, 'utf8');
      artifactEntries.push({
        metadata: {
          id,
          projectId,
          revision: request.baseRevision,
          kind: 'schematic-svg' as const,
          name: `schematic-${id}.svg`,
          mediaType: 'image/svg+xml',
          size: Buffer.byteLength(page.svg),
          source: 'eda' as const,
          createdAt: capturedAt,
        },
        file,
      });
      snapshot.pages.push({
        artifactId: id,
        name: page.name,
        hostPageUuid: page.hostPageUuid,
        fileName: page.fileName,
        width: page.width,
        height: page.height,
      });
    }

    const validatedSnapshot = SchematicSnapshotSchema.parse(snapshot);
    this.store.transaction(() => {
      for (const item of artifactEntries) this.store.addArtifact(item.metadata, item.file);
      this.store.saveSchematic(validatedSnapshot);
    });

    let powerDesignId: string | null = null;
    if (request.syncToPower) {
      try {
        const currentRev = this.store.project(projectId).revision;
        const design = await this.power.importSnapshot(
          projectId,
          currentRev,
          request.powerTemplate,
          built.connectivitySnapshot,
          false,
          true,
        );
        powerDesignId = design.id;
      } catch {
        powerDesignId = null;
      }
    }

    const report = SchematicGenerationReportSchema.parse({
      snapshot: validatedSnapshot,
      eprj3Path: built.eprj3Path,
      hostProjectUuid: built.hostProjectUuid,
      schematicUuid: built.schematicUuid,
      pageUuid: built.pageUuid,
      pcbUuid: built.pcbUuid,
      placedComponents: built.placedComponents,
      netSummary: built.netSummary,
      unmatchedRequestedPins: built.unmatchedRequestedPins,
      drcViolationCount: built.drcViolationCount,
      netlistVerified: built.netlistVerified,
      powerDesignId,
    });
    this.store.saveSchematicGeneration(projectId, report);
    const curStage = this.store.project(projectId).stage;
    if (curStage !== 'delivery') this.store.setStage(projectId, 'drawing');
    return report;
  }

  private async runPcb(projectId: string, request: GeneratePcbLayoutRequest): Promise<PcbSnapshot> {
    const priorSch = this.store.schematicGeneration(projectId);
    const priorPcb = this.store.pcb(projectId);
    const eprj3Path = priorSch?.eprj3Path ?? priorPcb?.eprj3Path;
    if (!eprj3Path) {
      throw new AppError(409, 'schematic_missing_for_pcb', '尚未为该工程生成嘉立创 .eprj3 原理图，请先生成原理图再同步 PCB 排板');
    }
    try {
      await access(eprj3Path);
    } catch {
      throw new AppError(409, 'eprj3_missing_on_disk', '未在磁盘找到工程关联的 .eprj3 文件，请重新生成原理图');
    }

    const built = await this.builder.generatePcb(
      eprj3Path,
      {
        schematicUuid: priorSch?.schematicUuid ?? priorPcb?.schematicUuid,
        pcbUuid: priorSch?.pcbUuid ?? priorPcb?.pcbUuid,
      },
      {
        boardWidthMm: request.boardWidthMm,
        boardHeightMm: request.boardHeightMm,
        placements: request.placements,
        autoLayout: request.autoLayout,
        autoRoute: request.autoRoute,
        powerNets: request.powerNets,
        powerTrackWidthMil: request.powerTrackWidthMil,
        copperPour: request.copperPour,
        pourNet: request.pourNet,
        pourInsetMm: request.pourInsetMm,
      },
    );

    const capturedAt = new Date().toISOString();
    const artifactsDir = join(this.dataDir, 'artifacts');
    await mkdir(artifactsDir, { recursive: true });
    const svgArtifactId = randomUUID();
    const svgFile = `${svgArtifactId}.svg`;
    await writeFile(join(artifactsDir, svgFile), built.svg, 'utf8');

    const snapshot = PcbSnapshotSchema.parse({
      id: randomUUID(),
      projectId,
      revision: request.baseRevision,
      eprj3Path: built.eprj3Path,
      hostProjectUuid: built.hostProjectUuid,
      schematicUuid: built.schematicUuid,
      pcbUuid: built.pcbUuid,
      capturedAt,
      svgArtifactId,
      boardWidthMm: built.boardWidthMm,
      boardHeightMm: built.boardHeightMm,
      importedFromSchematic: built.importedFromSchematic,
      autoRouted: built.autoRouted,
      routeState: built.routeState,
      components: built.components,
      pads: built.pads,
      tracks: built.tracks,
      vias: built.vias,
      ratlines: built.ratlines,
      pours: built.pours ?? [],
      ratlineCount: built.ratlineCount,
      trackCount: built.trackCount,
      drc: built.drc,
    });

    this.store.transaction(() => {
      this.store.addArtifact({
        id: svgArtifactId,
        projectId,
        revision: request.baseRevision,
        kind: 'pcb-svg',
        name: `pcb-${svgArtifactId.slice(0, 8)}.svg`,
        mediaType: 'image/svg+xml',
        size: Buffer.byteLength(built.svg),
        source: 'eda',
        createdAt: capturedAt,
      }, svgFile);
      this.store.savePcb(snapshot);
      if (snapshot.drc.passed && snapshot.ratlineCount === 0) {
        this.store.setStage(projectId, 'delivery');
      } else if (this.store.project(projectId).stage !== 'delivery') {
        this.store.setStage(projectId, 'drawing');
      }
    });

    return snapshot;
  }

  async close() {
    this.closing = true;
    await Promise.allSettled([...this.pending]);
  }
}
