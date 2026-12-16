// 25 fps grayscale clips. A one-frame flash in clip 2 must not become two extra cuts.
export const clips = [
  [12, 12, 180, 180],
  [12, 12, 255, 12, 12, 180, 180, 180, 64, 64],
];

export function localViewer(frames: number[]): string {
  return `<!doctype html>
<html lang="zh"><meta charset="utf-8"><title>本机切镜标记</title>
<h1>切点复核</h1>
<label>标记 <select id="marks"></select></label>
<label>修订帧号 <input id="frame" type="number" min="0"></label>
<button id="apply">更新标记</button>
<p><output id="position"></output></p>
<div id="preview" style="width:320px;height:180px"></div>
<script>
const frames = ${JSON.stringify(frames)};
const marks = document.querySelector('#marks');
const frame = document.querySelector('#frame');
const changes = frames.map((v, i) => Math.abs(v - frames[i - 1]) > 80);
for (let i = 1; i < frames.length; i++) {
  if (!changes[i]) continue;
  if (changes[i + 1] && frames[i - 1] === frames[i + 1]) {
    i++;
    continue;
  }
  marks.add(new Option('第 ' + i + ' 帧', i));
}
function jump() {
  if (!marks.length) return;
  const i = Number(marks.value);
  frame.value = i;
  document.querySelector('#position').textContent = (i / 25).toFixed(2) + ' 秒';
  document.querySelector('#preview').style.background = 'rgb(' + [frames[i], frames[i], frames[i]].join(',') + ')';
}
frame.max = frames.length - 1;
marks.onchange = jump;
document.querySelector('#apply').onclick = () => {
  const i = frame.valueAsNumber;
  if (marks.length && Number.isInteger(i) && i >= 0 && i < frames.length) {
    marks.options[marks.selectedIndex] = new Option('第 ' + i + ' 帧', i, true, true);
    jump();
  }
};
jump();
</script></html>
`;
}

// Run the delivered page's handlers with a tiny DOM substitute. No network or browser dependency.
export const checkViewer = `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const page = readFileSync("cuts.html", "utf8");
const script = page.split("<script>")[1].split("</script>")[0];
const marks = {
  options: [], selectedIndex: 0,
  get value() { return this.options[this.selectedIndex].value; },
  get length() { return this.options.length; },
  add(option) { this.options.push(option); }
};
const elements = { marks, frame: {}, preview: { style: {} }, position: {}, apply: {} };
runInNewContext(script, {
  document: { querySelector: id => elements[id.slice(1)] },
  Option: class { constructor(label, value) { this.value = String(value); } }
});
assert.deepEqual(marks.options.map(m => m.value), ["5", "8"]);
assert.equal(elements.position.textContent, "0.20 秒");
marks.selectedIndex = 1;
marks.onchange();
assert.equal(elements.position.textContent, "0.32 秒");
assert.equal(elements.preview.style.background, "rgb(64,64,64)");
elements.frame.valueAsNumber = 7;
elements.apply.onclick();
marks.selectedIndex = 0;
marks.onchange();
marks.selectedIndex = 1;
marks.onchange();
assert.equal(elements.position.textContent, "0.28 秒");
assert.equal(elements.preview.style.background, "rgb(180,180,180)");
console.log("verified local marks 5,8 and correction 8->7");
`;
