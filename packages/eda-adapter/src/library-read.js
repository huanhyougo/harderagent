// Only these library reads are allowed. Arguments are supplied separately by the CLI.
const input = __CLI__.args;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function extractProps(row) {
  const base = (row?.property && typeof row.property === 'object' ? row.property : null)
    || (row?.otherProperty && typeof row.otherProperty === 'object' ? row.otherProperty : null)
    || {};
  const inner = (base.otherProperty && typeof base.otherProperty === 'object') ? base.otherProperty : base;
  const merged = { ...inner };
  if (row?.supplierId && !merged['Supplier Part']) merged['Supplier Part'] = String(row.supplierId);
  if (row?.manufacturer && !merged['Manufacturer']) merged['Manufacturer'] = String(row.manufacturer);
  if (row?.manufacturerId && !merged['Manufacturer Part']) merged['Manufacturer Part'] = String(row.manufacturerId);
  return merged;
}

async function withLibReady(fn) {
  try { await eda.dmt_Project?.waitForReady?.(); } catch {}
  let lastErr;
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      if (attempt > 0 && eda.lib_LibrariesList?.getSystemLibraryUuid) {
        await eda.lib_LibrariesList.getSystemLibraryUuid().catch(() => {});
      }
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || err || '');
      if (attempt < 11 && /初始化|init|not ready|busy/i.test(msg)) {
        await sleep(500);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function mapRow(row) {
  return {
    uuid: row.uuid,
    libraryUuid: row.libraryUuid,
    name: row.name,
    description: row.description,
    symbolUuid: row.symbolUuid || row.symbol?.uuid,
    footprintUuid: row.footprintUuid || row.footprint?.uuid,
    footprintName: row.footprintName || row.footprint?.name,
    property: extractProps(row),
  };
}

async function queryOne(rawQ) {
  const q = String(rawQ || '').trim();
  if (!q) return [];
  let found = [];
  const lcscMatch = /^C\d+$/i.exec(q)?.[0]?.toUpperCase() || null;
  if (lcscMatch && typeof eda.lib_Device.searchByProperties === 'function') {
    try { found = (await eda.lib_Device.searchByProperties({ supplierId: lcscMatch })) || []; } catch {}
  }
  if (!found.length) {
    found = (await eda.lib_Device.search(q, undefined, undefined, undefined, 8, 1)) || [];
  }
  return found.slice(0, 8).map(mapRow);
}

if (input.action === 'search') {
  return await withLibReady(() => queryOne(input.query));
}

if (input.action === 'search_batch') {
  const list = Array.isArray(input.queries) ? input.queries.slice(0, 20) : [];
  return await withLibReady(async () => {
    const out = {};
    for (const q of list) {
      out[String(q)] = await queryOne(q);
    }
    return out;
  });
}

if (input.action === 'inspect') {
  const row = await withLibReady(() => eda.lib_Device.get(input.deviceUuid, input.libraryUuid));
  if (!row) return null;
  return {
    uuid: row.uuid,
    libraryUuid: row.libraryUuid,
    name: row.name,
    description: row.description,
    association: row.association,
    property: extractProps(row),
  };
}

throw new Error('Unsupported library read');
