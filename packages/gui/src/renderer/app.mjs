// 渲染进程：只管 UI 交互与展示，不做任何识别或文件解析。
//
// 拖拽：Electron 下 File 对象拿不到真实路径（安全限制），
// 用 webUtils.getPathForFile 取；拿不到时回退到「选择文件」对话框。

const state = {
  mode: 'redact',
  files: { redact: [], restore: [], scan: [] },
  outDir: { redact: null, restore: null },
  rulesFile: null,      // CLI --rules 对齐
  mappingSource: null,  // CLI --mapping 对齐（还原页）
};

// 把任意文本安全地插入 innerHTML。
// 占位符与文件名都可能来自用户文件，含 < > & 时必须转义，否则会被当成标签。
function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ISSUES#5：白名单文本框 → 数组（每行一条，trim 去空）
function parseWhitelist(id) {  const raw = $(id)?.value ?? '';
  const items = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (items.length > 500) {
    // 静默截断比报错更糟：用户贴 600 行会无感知丢 100 条
    window.alert(`白名单条目过多（${items.length} 条），仅保留前 500 条。`);
    items.length = 500;
  }
  return items;
}

const $ = (id) => document.getElementById(id);

// ── Tab 切换 ────────────────────────────────────────────────────────────────
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    state.mode = btn.dataset.tab;
    $(`panel-${state.mode}`).classList.add('active');
  });
});

// ── 选择文件 / 文件夹 ───────────────────────────────────────────────────────
async function pickFiles(mode) {
  const paths = await window.api.openFiles();
  if (paths.length) addFiles(mode, paths);
}

async function pickFolder(mode) {
  const dir = await window.api.openFolder();
  if (dir) addFiles(mode, [dir]);
}

function addFiles(mode, paths) {
  state.files[mode] = [...new Set([...state.files[mode], ...paths])];
  syncButtons();
}

function modeLabel(mode) {
  return mode === 'redact' ? '脱敏' : mode === 'scan' ? '检测' : '还原';
}

function syncButtons() {
  for (const mode of ['redact', 'restore', 'scan']) {
    const btn = $(`start-${mode}`);
    if (!btn) continue;
    btn.disabled = state.files[mode].length === 0;
    btn.textContent = state.files[mode].length
      ? `开始${modeLabel(mode)}（${state.files[mode].length} 项）`
      : `开始${modeLabel(mode)}`;
  }
}

$('pick-redact').addEventListener('click', () => pickFiles('redact'));
$('pick-folder-redact').addEventListener('click', () => pickFolder('redact'));
$('pick-scan').addEventListener('click', () => pickFiles('scan'));
$('pick-folder-scan').addEventListener('click', () => pickFolder('scan'));
$('pick-restore').addEventListener('click', () => pickFiles('restore'));
$('pick-folder-restore').addEventListener('click', () => pickFolder('restore'));

// ── 拖拽 ────────────────────────────────────────────────────────────────────
for (const mode of ['redact', 'restore', 'scan']) {
  const zone = $(`drop-${mode}`);
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', async (e) => {
    e.preventDefault();
    zone.classList.remove('over');
    const paths = [];
    for (const f of e.dataTransfer.files) {
      // Electron 通过 webUtils 暴露真实路径；渲染进程无直接 fs
      const p = window.api.pathForFile?.(f);
      if (p) paths.push(p);
    }
    if (!paths.length) {
      // 拿不到路径时退回对话框，避免静默失败
      await pickFiles(mode);
      return;
    }
    addFiles(mode, paths);
  });
}

// ── 输出目录 ────────────────────────────────────────────────────────────────
for (const mode of ['redact', 'restore']) {
  $(`change-out-${mode}`).addEventListener('click', async () => {
    const dir = await window.api.chooseOutput();
    if (dir) { state.outDir[mode] = dir; renderOutDir(mode); }
  });
  $(`clear-out-${mode}`).addEventListener('click', () => {
    state.outDir[mode] = null;
    renderOutDir(mode);
  });
}

function renderOutDir(mode) {
  const el = $(`out-${mode}`);
  const pathEl = $(`out-${mode}-path`);
  if (state.outDir[mode]) {
    el.classList.remove('hidden');
    pathEl.textContent = state.outDir[mode];
  } else {
    el.classList.add('hidden');
  }
}

// ── 规则文件 / 映射来源选择（CLI --rules / --mapping 对齐）─────────────────
$('pick-rules-redact').addEventListener('click', async () => {
  const p = await window.api.chooseRulesFile();
  if (p) { state.rulesFile = p; $('rules-file-redact-path').textContent = p; }
});
$('clear-rules-redact').addEventListener('click', () => {
  state.rulesFile = null;
  $('rules-file-redact-path').textContent = '未选择';
});
// 口令框不会自动清空（连续处理多批时重输很难用），给用户一个显式的清除入口：
// 口令留在输入框里，屏幕被旁人看到就等同泄露。
for (const mode of ['redact', 'restore']) {
  $(`clear-passphrase-${mode}`)?.addEventListener('click', () => {
    const box = $(`passphrase-${mode}`);
    if (box) box.value = '';
  });
}
$('pick-mapping-restore').addEventListener('click', async () => {
  const p = await window.api.chooseMapping();
  if (p) { state.mappingSource = p; $('mapping-source-path').textContent = p; }
});
$('clear-mapping-restore').addEventListener('click', () => {
  state.mappingSource = null;
  $('mapping-source-path').textContent = '自动查找（产物旁 / 祖先 .pii-mappings）';
});

// ── 执行任务 ────────────────────────────────────────────────────────────────
function resetUI(mode) {
  $('progress').classList.remove('hidden');
  $('result').classList.add('hidden');
  $('bar-fill').style.width = '0%';
  $('progress-text').textContent = '准备中…';
  $(`start-${mode}`).disabled = true;
}

let collected = [];

window.api.onProgress((msg) => {
  if (msg.kind === 'file') {
    collected.push(msg);
    const pct = Math.round(((msg.index + 1) / msg.total) * 100);
    $('bar-fill').style.width = `${pct}%`;
    $('progress-text').textContent = `(${msg.index + 1}/${msg.total}) ${msg.file}`;
  } else if (msg.kind === 'summary') {
    showSummary(msg);
  } else if (msg.kind === 'fatal') {
    $('progress-text').textContent = `失败：${msg.message}`;
  }
});

window.api.onError((msg) => {
  $('progress-text').textContent = `出错：${msg.message}`;
});

window.api.onDone(() => {
  $('progress').classList.add('hidden');
  $(`start-${state.mode}`).disabled = false;
});

function showSummary(sum) {
  $('result').classList.remove('hidden');
  $('result-title').textContent = state.mode === 'redact' ? '脱敏完成' : '还原完成';

  const list = $('file-list');
  list.innerHTML = '';
  for (const f of collected) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = f.file;
    const status = document.createElement('span');
    status.className = `status ${f.status === 'failed' ? 'failed' : f.status === 'readonly' ? 'readonly' : 'ok'}`;
    status.textContent = f.status === 'failed'
      ? `失败：${f.error}`
      : f.status === 'readonly'
        ? '仅检测（不回写）'
        : f.status === 'scanned'
          ? `检测到 ${f.hits} 处${f.skippedGeneric && Object.keys(f.skippedGeneric).length ? `，另有 ${Object.values(f.skippedGeneric).reduce((s, v) => s + v, 0)} 处通用职能词按设计未计` : ''}`
          : f.status === 'redacted'
            ? `已脱敏 ${f.replaced} 处`
            : `已还原 ${f.restored} 处${f.unresolved?.length ? `，${f.unresolved.length} 种未还原` : ''}`;
    li.append(name, status);
    list.append(li);
  }

  const parts = [`成功 ${sum.ok} / 共 ${sum.total}`];
  if (sum.failed) parts.push(`失败 ${sum.failed}`);
  if (sum.replaced) parts.push(`${state.mode === 'scan' ? '命中' : '脱敏'} ${sum.replaced} 处`);
  if (sum.restored) parts.push(`还原 ${sum.restored} 处`);
  const types = Object.entries(sum.entities || {}).map(([k, v]) => `${k} ${v}`).join(' · ');

  let html = parts.join(' · ');
  if (types) html += `<br>实体分布：${types}`;

  // 还原时若没勾选"覆盖写回"，原文件仍是脱敏状态，产物在 -restored/ 目录里。
  // 用户很容易以为"还原没生效"，这里明确指出来。
  if (state.mode === 'restore' && !$( 'overwrite-restore').checked && sum.restored > 0) {
    const outs = collected.filter((f) => f.output).map((f) => f.output);
    if (outs.length) {
      html += `<div class="hint">还原产物已写入新文件，原文件保持不变：<br>${
        outs.map((o) => `<code>${escapeHtml(o)}</code>`).join('<br>')}</div>`;
    }
  }

  // 有占位符没还原：必须显眼，否则用户会以为还原完整了。
  // 最常见原因是映射来源不对（用了别批次的映射），或模型把占位符改坏了。
  if (state.mode === 'restore') {
    const missed = collected.filter((f) => f.unresolved?.length);
    if (missed.length) {
      const total = missed.reduce((s, f) => s + f.unresolved.length, 0);
      const sample = missed.flatMap((f) => f.unresolved).slice(0, 5).join(' ');
      html += `<div class="hint warn">`
        + `<strong>有 ${total} 种占位符没找到对应原文，已原样保留：</strong><br>`
        + `<code>${escapeHtml(sample)}</code>${total > 5 ? ' …' : ''}<br>`
        + `常见原因：这份文件用的是别的批次的映射，或大模型改坏了占位符格式。`
        + `可把文件放回脱敏输出目录再试（会自动按祖先目录找映射）。`
        + `</div>`;
    }
    // B2：被模型改坏的占位符（全角冒号/空格/方括号）——既不命中还原，
    // 也不进上面的统计。只给候选，由用户自己改，工具不替他猜。
    const nearList = collected.flatMap((f) => f.nearPlaceholders || []);
    const uniqNear = [...new Map(nearList.map((x) => [x.found, x])).values()];
    if (uniqNear.length) {
      html += `<div class="hint warn">`
        + `<strong>另有 ${uniqNear.length} 种占位符写法不规范，未参与还原：</strong><br>`
        + uniqNear.slice(0, 5).map((x) => `<code>${escapeHtml(x.found)}</code> → 可能是 `
          + `<code>${escapeHtml(x.suggestion)}</code>${x.resolvable ? '（映射里有）' : '（映射里也没有）'}`)
          .join('<br>')
        + `${uniqNear.length > 5 ? '<br>…' : ''}<br>`
        + `工具不会自动替换这类写法——猜错等于把别人的资料填进你的文件。`
        + `确认无误后可手动替换成规范形式再跑一次。`
        + `</div>`;
    }
  }

  // 脱敏产出的批次映射库：告诉用户它在哪、以及它能干什么用。
  // 这是「脱敏 → 大模型处理 → 还原」在 GUI 侧能跑通的关键。
  if (sum.mappingSet) {
    // 加密状态直接影响用户下一步（要不要记住口令），必须在界面上说清楚
    const enc = sum.mappingSet.encrypted;
    html += `<div class="hint">批次映射库已生成（${enc ? '<strong>已加密</strong>，还原时需同一口令' : '<strong>含明文原文</strong>，勿外发'}）：<br>`
      + `<code>${escapeHtml(sum.mappingSet.dir)}</code><br>`
      + `把脱敏文件交给大模型处理后，即使改名换目录，放回该目录下即可还原。`
      + (enc ? '<br><strong>口令遗失将无法还原，请单独保管。</strong>' : '')
      + `</div>`;
  }

  // 预览只展示掩码值，完整 PII 永不上屏
  if (sum.preview?.length) {
    html += `<div class="preview">识别预览（已掩码）：<br>${sum.preview
      .map((p) => `${escapeHtml(p.type)}: ${escapeHtml(p.masked)}`).join('<br>')}</div>`;
  }
  if (sum.errors?.length) {
    html += `<br><span style="color:#b91c1c">${sum.errors
      .map((e) => `${escapeHtml(e.file)}: ${escapeHtml(e.message)}`).join('<br>')}</span>`;
  }
  $('summary').innerHTML = html;
  $('bar-fill').style.width = '100%';
}

// 覆盖写回：勾选后禁用输出目录（两者互斥）。
// 这是不可撤销操作，启动前再弹一次确认。
for (const mode of ['redact', 'restore']) {
  const cb = $(`overwrite-${mode}`);
  cb.addEventListener('change', () => {
    const on = cb.checked;
    cb.closest('.optcheck').classList.toggle('checked', on);
    // 互斥：勾选覆盖时，输出目录行置灰
    const outRow = $(`out-${mode}`);
    outRow.classList.toggle('disabled', on);
  });
}

// ISSUES#5：scan 模式只读不写，无覆盖确认、无输出目录
$('start-scan').addEventListener('click', async () => {
  collected = [];
  resetUI('scan');
  await window.api.startTask('scan', {
    files: state.files.scan,
    outDir: null,
    overwrite: false,
    whitelist: parseWhitelist('whitelist-scan'),
  });
});

for (const mode of ['redact', 'restore']) {
  $(`start-${mode}`).addEventListener('click', async () => {
    const overwrite = $(`overwrite-${mode}`).checked;

    if (overwrite) {
      const n = state.files[mode].length;
      const verb = mode === 'redact' ? '脱敏' : '还原';
      const ok = window.confirm(
        `确定要直接覆盖写回原文件吗？\n\n`
        + `将对 ${n} 个输入执行${verb}，原内容会被替换且无法撤销。\n`
        + `建议先自行备份。`,
      );
      if (!ok) return;
    }

    collected = [];
    resetUI(mode);
    // ISSUES#5：白名单来自每模式的 textarea（restore 页无白名单，置空）
    const whitelist = mode === 'restore' ? [] : parseWhitelist(`whitelist-${mode}`);
    // 映射库口令：只随本次任务传给 worker，不写 localStorage、不落日志。
    // 留空即不加密（保持旧行为），还原页留空则由 worker 报「需要口令」。
    // scan 页没有口令输入框（它不写映射，也只需要读），取到 undefined → null。
    //
    // 刻意**不**在任务结束后清空输入框：连续处理多批文件时每批都要重输会很难用。
    // 代价是口令明文留在输入框里，屏幕被旁人看到就等同泄露——界面上已写明
    // 「口令不写入磁盘」但没写明这一点，所以这里记录取舍，不擅自改变行为。
    const passphrase = ($(`passphrase-${mode}`)?.value ?? '').trim() || null;
    await window.api.startTask(mode, {
      files: state.files[mode],
      outDir: overwrite ? null : state.outDir[mode],
      overwrite,
      whitelist,
      passphrase,
      // CLI 对齐：--rules（脱敏/检测）与 --mapping（还原）
      rulesFile: mode === 'restore' ? null : state.rulesFile,
      mappingSource: mode === 'restore' ? state.mappingSource : null,
    });
  });
}

syncButtons();
