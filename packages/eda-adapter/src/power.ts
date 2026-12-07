import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  EdaConnectivitySnapshotSchema, EdaContextSchema, HostPageSchema,
  type EdaConnectivityComponent, type EdaConnectivitySnapshot, type EdaContext,
} from '@harderagent/contracts';
import { cli, LibraryError } from './parts.js';
import { hashText } from './hash.js';

const HostPinSchema = z.object({ number: z.string(), name: z.string(), net: z.string().nullable().optional(), noConnect: z.boolean().optional() });
const HostComponentSchema = z.object({
  componentId: z.string(), designator: z.string(), name: z.string(), mpn: z.string().nullable().optional(),
  pages: z.array(z.string()).optional(), properties: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  library: z.object({ libraryUuid: z.string().nullable().optional(), deviceUuid: z.string().nullable().optional(), symbolUuid: z.string().nullable().optional(), footprintUuid: z.string().nullable().optional() }).optional(),
  pins: z.array(HostPinSchema).optional(),
});
const HostPageResultSchema = z.object({
  uuid: z.string(), name: z.string(), netlist: z.string(), components: z.array(HostComponentSchema).max(20000),
});
const HostResultSchema = z.object({
  context: EdaContextSchema.omit({ sessionId: true }), pages: z.array(HostPageResultSchema).max(100),
  focusRestored: z.boolean().nullable(), warnings: z.array(z.string()).max(500).optional(),
});
type HostResult = z.infer<typeof HostResultSchema>;

export type PowerEdaTarget = { sessionId: string; hostProjectUuid: string; pageUuids: string[]; template: 'analog-power-ic' | 'mcu-digital-control' };
export type PowerEdaRead = { snapshot: EdaConnectivitySnapshot; context: EdaContext; focusRestored: boolean | null; warnings: string[] };
export type PowerEdaSessionSummary = {
  sessionId: string;
  status: string;
  origin?: string;
  path?: string | null;
  title?: string | null;
  headless?: boolean;
};
export type PowerEdaProvider = {
  context: (sessionId?: string) => Promise<EdaContext>;
  read: (target: Omit<PowerEdaTarget, 'template'>) => Promise<PowerEdaRead>;
  sessions?: () => Promise<PowerEdaSessionSummary[]>;
};

export const POWER_EDA_API_REFERENCES = [
  'DMT_EditorControl.openDocument / activateDocument（官方 API 类型；4.1.126 的 waitForDocumentReady 需要文档参数，桥接不无参调用）',
  'SCH_PrimitiveComponent.getAll / getState_* / getAllPins（官方 API 类型）',
  'SCH_Netlist.getNetlist("JLCEDA")（官方 API 类型；4.1.109+ 实际为 components 对象 + pinInfoMap；同时兼容 components[] 旧形状）',
];

/** 读取 JLCEDA 默认 JSON 网表：兼容实际 components 对象 + pinInfoMap 与旧 components[]。 */
export function parseJlcNetlist(text: string): { pins: Map<string, { net: string | null; name: string; number: string }>; components: any[] } {
  if (!text.trim()) return { pins: new Map(), components: [] };
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new LibraryError('JLCEDA 网表不是 JSON；当前只支持官方默认 JSON 格式，无法安全解析 Protel 文本'); }
  const root = value as Record<string, unknown>;
  const pins = new Map<string, { net: string | null; name: string; number: string }>();
  const components: any[] = [];
  const addPin = (refdes: string, pin: any) => {
    if (!pin || typeof pin !== 'object' || !refdes) return;
    const number = String(pin.number ?? pin.pinNumber ?? pin.pin ?? '');
    if (!number) return;
    const netValue = pin.net ?? pin.netName ?? pin.net_name;
    const net = typeof netValue === 'object' && netValue ? String((netValue as any).name ?? (netValue as any).net ?? '') || null : typeof netValue === 'string' ? (netValue || null) : null;
    pins.set(`${refdes}:${number}`, { net, name: String(pin.name ?? pin.pinName ?? ''), number });
  };
  const readComponent = (component: any) => {
    if (!component || typeof component !== 'object') return;
    const props = component.props && typeof component.props === 'object' ? component.props : {};
    const refdes = String(component.designator ?? component.refdes ?? component.reference ?? props.Designator ?? component.name ?? '');
    if (!refdes) return;
    if (!components.includes(component)) components.push(component);
    if (Array.isArray(component.pins)) for (const pin of component.pins) addPin(refdes, pin);
    if (component.pinInfoMap && typeof component.pinInfoMap === 'object') for (const pin of Object.values(component.pinInfoMap)) addPin(refdes, pin);
  };
  const candidates: unknown[] = [root.components, root.parts, root.devices];
  const visit = (node: unknown, depth: number) => {
    if (depth > 4 || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(item => visit(item, depth + 1)); return; }
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      if (['components', 'parts', 'devices'].includes(key)) candidates.push(child);
      else visit(child, depth + 1);
    }
  };
  visit(value, 0);
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) candidate.forEach(readComponent);
    else if (candidate && typeof candidate === 'object') for (const component of Object.values(candidate as Record<string, unknown>)) readComponent(component);
  }
  return { pins, components };
}

function buildSnapshot(host: HostResult, target: Omit<PowerEdaTarget, 'template'>): PowerEdaRead {
  const pageNames = new Map(host.context.pages.map(page => [page.uuid, page.name]));
  const warnings: string[] = [...(host.warnings ?? [])];
  const seen = new Map<string, EdaConnectivityComponent>();
  for (const page of host.pages) {
    let parsed: ReturnType<typeof parseJlcNetlist>;
    try { parsed = parseJlcNetlist(page.netlist); }
    catch (error) { warnings.push(`${page.name}: ${error instanceof Error ? error.message : '网表解析失败'}`); parsed = { pins: new Map(), components: [] }; }
    for (const component of page.components) {
      const refdes = String(component.designator || '').trim();
      if (!refdes) { warnings.push(`${page.name} 有缺少位号的器件，已跳过`); continue; }
      const props: Record<string, string | number | boolean> = { ...(component.properties ?? {}) };
      const netComp = parsed.components.find(item => String(item.designator ?? item.refdes ?? item.reference ?? item.props?.Designator ?? '').trim() === refdes);
      const netProps = netComp?.props && typeof netComp.props === 'object' ? netComp.props as Record<string, unknown> : {};
      const mpn = component.mpn
        || (typeof props['Manufacturer Part'] === 'string' && props['Manufacturer Part'] ? props['Manufacturer Part'] : null)
        || (typeof props.MPN === 'string' && props.MPN ? props.MPN : null)
        || (typeof netProps['Manufacturer Part'] === 'string' && netProps['Manufacturer Part'] ? netProps['Manufacturer Part'] : null)
        || (typeof netProps.MPN === 'string' && netProps.MPN ? netProps.MPN : null);
      const kind = String(props['HarderPartKind'] ?? props.PartKind ?? 'unknown');
      const supported = ['buck', 'ldo', 'load_switch', 'inductor', 'capacitor', 'resistor', 'load', 'connector', 'test_point', 'other', 'unknown'];
      const basePins: { number: string; name: string; net: string | null; noConnect: boolean }[] = component.pins?.length
        ? component.pins.map(pin => ({ number: pin.number, name: pin.name, net: pin.net ?? null, noConnect: pin.noConnect ?? false }))
        : [...parsed.pins.entries()].filter(([key]) => key.startsWith(`${refdes}:`)).map(([, pin]) => ({ number: pin.number, name: pin.name, net: pin.net, noConnect: false }));
      const componentPins = basePins.map(pin => {
        const fromNetlist = parsed.pins.get(`${refdes}:${pin.number}`);
        return { number: pin.number, name: pin.name || fromNetlist?.name || pin.number, net: fromNetlist?.net ?? pin.net ?? null, noConnect: pin.noConnect };
      });
      const key = `${page.uuid}:${refdes}`;
      const existing = seen.get(key);
      if (existing) {
        const pinByNum = new Map(existing.pins.map(pin => [pin.number, pin]));
        for (const pin of componentPins) {
          const prev = pinByNum.get(pin.number);
          if (!prev || (!prev.net && pin.net)) pinByNum.set(pin.number, pin);
        }
        existing.pins = [...pinByNum.values()];
        existing.properties = { ...props, ...existing.properties, PageName: pageNames.get(page.uuid) ?? page.name };
      } else {
        seen.set(key, {
          hostId: `${page.uuid}:${component.componentId}`, rawPrimitiveId: component.componentId, refdes, name: component.name || '', mpn: mpn || null,
          kind: supported.includes(kind) ? kind as EdaConnectivityComponent['kind'] : 'unknown',
          kindSource: kind === 'unknown' ? 'unresolved' : 'eda_library',
          pins: componentPins,
          properties: { ...props, PageName: pageNames.get(page.uuid) ?? page.name },
          pageUuid: page.uuid, schematicUuid: host.context.pages.find(item => item.uuid === page.uuid)?.schematicUuid ?? null,
          library: { libraryUuid: component.library?.libraryUuid ?? null, deviceUuid: component.library?.deviceUuid ?? null, symbolUuid: component.library?.symbolUuid ?? null, footprintUuid: component.library?.footprintUuid ?? null },
          sourceHash: '',
        });
      }
    }
  }
  const components = [...seen.values()].map(component => ({ ...component, sourceHash: hashConnectivity(component) }));
  if (!components.length) throw new LibraryError('嘉立创读取结果没有 part 器件；空连接不能标记为成功导入');
  if (!components.some(component => component.pins.some(pin => pin.net))) throw new LibraryError('嘉立创读取结果没有任何已连接引脚；网表/结构不支持或为空，不能标记为成功导入');
  const sourceHash = hashText(JSON.stringify({
    context: host.context,
    pages: host.pages.map(page => ({ uuid: page.uuid, name: page.name, netlist: page.netlist, components: page.components })),
    components,
  }));
  const snapshot = EdaConnectivitySnapshotSchema.parse({
    format: 'harderagent-eda-connectivity-v1', source: 'eda_live', capturedAt: new Date().toISOString(),
    originLabel: `${host.context.hostProjectName} / ${host.pages.map(page => page.name).join(' + ') || '无图页'}`,
    netlistFormat: 'JLCEDA', sourceHash,
    host: { sessionId: target.sessionId, hostProjectUuid: host.context.hostProjectUuid, hostProjectName: host.context.hostProjectName, pages: host.context.pages.map(page => ({ uuid: page.uuid, name: page.name })) },
    components, warnings,
  });
  return { snapshot, context: { ...host.context, sessionId: target.sessionId }, focusRestored: host.focusRestored, warnings };
}

function hashConnectivity(value: unknown) { return hashText(JSON.stringify(value)); }

export function createPowerEdaProvider(getPath: () => string): PowerEdaProvider {
  const SessionRowSchema = z.object({
    sessionId: z.uuid(),
    status: z.string(),
    origin: z.string().optional(),
    path: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
    headless: z.boolean().optional(),
  }).passthrough();
  async function sessions(): Promise<PowerEdaSessionSummary[]> {
    const path = getPath();
    if (!path || !/\.exe$/i.test(path)) throw new LibraryError('请先配置嘉立创客户端路径');
    return z.array(SessionRowSchema).parse(await cli(path, ['session', 'list'])).filter(s => s.status === 'alive');
  }
  async function invoke(sessionId: string, args: Record<string, unknown>) {
    return cli(getPath(), ['invoke', '--session', sessionId, '--ext-uuid', 'eda', '--code-file', fileURLToPath(new URL('./power-read.js', import.meta.url)), '--args', JSON.stringify(args), '--timeout', '30000'], 64_000_000);
  }
  return {
    sessions,
    async context(sessionId?: string) {
      const list = await sessions();
      if (!list.length) throw new LibraryError('请先打开嘉立创工程');
      let chosen: PowerEdaSessionSummary | undefined;
      if (sessionId) {
        chosen = list.find(s => s.sessionId === sessionId);
        if (!chosen) throw new LibraryError('所选嘉立创会话不存在或已关闭');
      } else if (list.length === 1) {
        chosen = list[0];
      } else {
        const withPath = list.filter(s => typeof s.path === 'string' && s.path.trim().length > 0);
        if (withPath.length === 1) chosen = withPath[0];
        else throw new LibraryError('存在多个会话，请在下方会话列表选择目标嘉立创工程后重试');
      }
      return EdaContextSchema.parse({ ...z.record(z.string(), z.unknown()).parse(await invoke(chosen.sessionId, { action: 'context' })), sessionId: chosen.sessionId });
    },
    async read(target) {
      if (!(await sessions()).some(session => session.sessionId === target.sessionId)) throw new LibraryError('所选会话已经关闭，请重新读取工程列表');
      const host = HostResultSchema.parse(await invoke(target.sessionId, { action: 'read', hostProjectUuid: target.hostProjectUuid, pageUuids: target.pageUuids }));
      return buildSnapshot(host, target);
    },
  };
}
