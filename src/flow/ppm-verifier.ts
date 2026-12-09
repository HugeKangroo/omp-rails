import { readFileSync } from "node:fs";

export function verifyPpmDeliverableContent(
  absPath: string,
  relPath: string,
  clause: string,
  criterion: string,
): void {
  const buf = readFileSync(absPath);
  let i = 0;
  const tokens: string[] = [];
  const isWs = (b: number) => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
  while (tokens.length < 4 && i < buf.length) {
    while (i < buf.length && (isWs(buf[i]!) || buf[i] === 0x23)) {
      if (buf[i] === 0x23) {
        while (i < buf.length && buf[i] !== 0x0a) i++;
      } else {
        i++;
      }
    }
    const start = i;
    while (i < buf.length && !isWs(buf[i]!) && buf[i] !== 0x23) i++;
    if (i > start) tokens.push(buf.subarray(start, i).toString("ascii"));
  }
  const [magic, wStr, hStr, mStr] = tokens;
  const w = Number(wStr);
  const h = Number(hStr);
  const maxv = Number(mStr);
  const invalidHeader = tokens.length < 4
    || (magic !== "P6" && magic !== "P3")
    || !Number.isInteger(w) || !Number.isInteger(h) || !Number.isInteger(maxv)
    || w <= 0 || h <= 0 || maxv <= 0 || maxv > 65535;
  if (invalidHeader) {
    throw new Error(`Deliverable "${relPath}" is not a valid PPM image (${tokens.join(" ") || "empty"}).`);
  }
  const count = w * h;
  const pixels: Array<[number, number, number]> = [];
  if (magic === "P6") {
    if (i >= buf.length || !isWs(buf[i]!)) {
      throw new Error(`Deliverable "${relPath}" has malformed P6 header.`);
    }
    i += 1;
    const bpc = maxv < 256 ? 1 : 2;
    const need = count * 3 * bpc;
    if (buf.length - i < need) {
      throw new Error(`Deliverable "${relPath}" has truncated P6 pixel payload (${buf.length - i}B < ${need}B).`);
    }
    for (let p = 0; p < count; p++) {
      const o = i + p * 3 * bpc;
      pixels.push(
        bpc === 1
          ? [buf[o]!, buf[o + 1]!, buf[o + 2]!]
          : [buf.readUInt16BE(o), buf.readUInt16BE(o + 2), buf.readUInt16BE(o + 4)],
      );
    }
  } else {
    const nums = buf.subarray(i).toString("ascii").replace(/#[^\n]*/g, "").trim().split(/\s+/).map(Number);
    if (nums.length < count * 3 || nums.some((n) => !Number.isInteger(n))) {
      throw new Error(`Deliverable "${relPath}" has invalid P3 pixel payload.`);
    }
    for (let p = 0; p < count; p++) {
      pixels.push([nums[p * 3]!, nums[p * 3 + 1]!, nums[p * 3 + 2]!]);
    }
  }
  const dimM = /\b(\d+)\s*[x×]\s*(\d+)\b/i.exec(clause);
  const expCount = dimM
    ? Number(dimM[1]) * Number(dimM[2])
    : (/\b(?:four|4)\s+(?:pure\s+\w+\s+)?pixels?\b|(?:四|4)\s*个?(?:纯[红蓝绿白黑])?像素/i.test(clause) ? 4 : null);
  if (expCount !== null && count !== expCount) {
    throw new Error(
      `Deliverable "${relPath}" failed pixel count check for "${criterion}": expected ${expCount} pixel(s), found ${count} (${w}x${h}).`,
    );
  }
  const colorRule: Array<[RegExp, string, [number, number, number]]> = [
    [/pure\s+red|\ball\s+red\b|纯红|全红|\(255,\s*0,\s*0\)/i, "pure red", [maxv, 0, 0]],
    [/pure\s+blue|\ball\s+blue\b|纯蓝|全蓝|\(0,\s*0,\s*255\)/i, "pure blue", [0, 0, maxv]],
    [/pure\s+green|\ball\s+green\b|纯绿|全绿|\(0,\s*255,\s*0\)/i, "pure green", [0, maxv, 0]],
    [/pure\s+white|\ball\s+white\b|纯白|全白|\(255,\s*255,\s*255\)/i, "pure white", [maxv, maxv, maxv]],
    [/pure\s+black|\ball\s+black\b|纯黑|全黑|\(0,\s*0,\s*0\)/i, "pure black", [0, 0, 0]],
  ];
  const matchedColors = colorRule.filter(([re]) => re.test(clause));
  const multiColorComposition = matchedColors.length > 1 || /\b(?:circle|square|rect|gradient|checker|stripe|border|on\s+(?:a\s+)?\w+\s+background)\b|背景/i.test(clause);
  const hit = !multiColorComposition ? matchedColors[0] : undefined;
  if (hit) {
    const [, cname, [er, eg, eb]] = hit;
    const bad = pixels.find(([r, g, b]) => r !== er || g !== eg || b !== eb);
    if (bad) {
      throw new Error(
        `Deliverable "${relPath}" failed PPM pixel color check for "${criterion}": expected all ${count} pixel(s) to be ${cname} (${er},${eg},${eb}), found (${bad[0]},${bad[1]},${bad[2]}).`,
      );
    }
  }
}
