// Arma ZIPs a mano (entradas sin comprimir) para probar el lector del directorio central.
export interface RawEntry {
  name: string;
  data?: Uint8Array;
  /** valores a declarar en el directorio central, si difieren de los reales */
  declaredUncompressed?: number;
  declaredCompressed?: number;
  flags?: number;
  method?: number;
}

export function makeZip(entries: RawEntry[], opts: { eocdTotal?: number; truncate?: number; zip64?: boolean } = {}): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const data = Buffer.from(e.data ?? Buffer.alloc(0));
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(e.flags ?? 0, 6);
    lh.writeUInt16LE(e.method ?? 0, 8);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    parts.push(lh, name, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(e.flags ?? 0, 8);
    ch.writeUInt16LE(e.method ?? 0, 10);
    ch.writeUInt32LE(e.declaredCompressed ?? data.length, 20);
    ch.writeUInt32LE(e.declaredUncompressed ?? data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += lh.length + name.length + data.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(opts.zip64 ? 0xffff : (opts.eocdTotal ?? entries.length), 8);
  eocd.writeUInt16LE(opts.zip64 ? 0xffff : (opts.eocdTotal ?? entries.length), 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  const all = Buffer.concat([...parts, cd, eocd]);
  return opts.truncate ? all.subarray(0, all.length - opts.truncate) : all;
}
