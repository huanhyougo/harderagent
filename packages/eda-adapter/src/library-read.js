// Only these library reads are allowed. Arguments are supplied separately by the CLI.
const input = __CLI__.args;
if (input.action === 'search') {
  const rows = await eda.lib_Device.search(input.query, undefined, undefined, undefined, 8, 1);
  return rows.map(row => ({
    uuid: row.uuid, libraryUuid: row.libraryUuid, name: row.name, description: row.description,
    symbolUuid: row.symbolUuid || row.symbol?.uuid,
    footprintUuid: row.footprintUuid || row.footprint?.uuid,
    footprintName: row.footprintName || row.footprint?.name,
    property: row.otherProperty || {},
  }));
}
if (input.action === 'inspect') {
  const row = await eda.lib_Device.get(input.deviceUuid, input.libraryUuid);
  if (!row) return null;
  return { uuid: row.uuid, libraryUuid: row.libraryUuid, name: row.name, description: row.description,
    association: row.association, property: row.property };
}
throw new Error('Unsupported library read');
