(() => {
    const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/';
    // 沒內嵌的中日韓字型（例如重新製作 OCR 時的 china-t、不少中文 PDF）要字元對照表才讀得出文字；
    // cdnjs 沒有提供 cmaps（403），改用 jsDelivr 上同一版的 pdfjs-dist
    const PDF_OPTIONS = { cMapUrl: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/cmaps/', cMapPacked: true };
    const $ = (id) => document.getElementById(id);
    const viewer = $('viewer');
    const pagesBox = $('pages');

    // ---------- 共用工具 ----------
    function escapeHtml(value) {
        return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[ch]));
    }
    async function api(url, body) {
        const res = await fetch(url, body === undefined ? {} : {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
        return data;
    }
    function notify(message) {
        $('notice').textContent = message;
        $('notice').hidden = false;
        clearTimeout(notify.timer);
        notify.timer = setTimeout(() => { $('notice').hidden = true; }, 3500);
    }
    const docApi = (name) => `/api/docs/${encodeURIComponent(name)}`;
    function loadScript(src) {
        return new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('無法載入 PDF.js（需要網路）'));
            document.head.appendChild(s);
        });
    }

    // ---------- 側邊欄 ----------
    let lastReported = null;
    let reportTimer = null;
    let app = { docs: [], state: { last: '', positions: {}, zoom: 1 } };
    let current = null;  // { name, pdf, pages, events }

    let sideView = 'files';
    let ocrArmed = null, ocrRunning = false;  // 「重新製作 OCR」按鈕：等待第二次確認的文件、正在辨識中
    let folderFiles = {};  // 資料夾路徑 → PDF 清單
    let collapsed = new Set();  // 收合的開啟資料夾（預設展開）
    let expanded = new Set();   // 展開的次級資料夾（預設收合，避免大型資料夾一次攤開）

    function docLabel(d) { return `${d.title}${d.pages ? `（頁 ${d.pages}）` : ''}`; }
    function docRow(d, action) {
        const title = escapeHtml(docLabel(d));
        return `<div class="doc-row${current?.name === d.name ? ' active' : ''}">
            <button class="doc-item" data-doc="${escapeHtml(d.name)}" title="${title}"${d.has_pdf ? '' : ' disabled'}>
                <span class="doc-name">${title}</span>
                ${d.has_pdf ? '' : '<span class="doc-note">找不到 PDF</span>'}
            </button>${action}</div>`;
    }
    function folderTree(pdfs) {
        const root = { dirs: new Map(), files: [] };
        pdfs.forEach((p) => {
            const parts = p.label.split(/[\\/]/);
            let node = root;
            parts.slice(0, -1).forEach((part) => {
                if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
                node = node.dirs.get(part);
            });
            node.files.push({ ...p, base: parts[parts.length - 1] });
        });
        return root;
    }
    function treeRows(node, key, depth) {
        const indent = `style="padding-left:${depth * 12}px"`;
        const dirs = [...node.dirs.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, child]) => {
            const id = `${key}/${name}`;
            const open = expanded.has(id);
            return `<div class="side-group" ${indent}>
                <button class="side-group-name" data-toggle-dir="${escapeHtml(id)}" title="${escapeHtml(name)}">${open ? '▾' : '▸'} ${escapeHtml(name)}</button>
            </div>${open ? treeRows(child, id, depth + 1) : ''}`;
        });
        const files = node.files.map((p) => {
            return `<div class="doc-row${current?.name === p.name ? ' active' : ''}" ${indent}>
                <button class="doc-item" data-path="${escapeHtml(p.path)}" title="${escapeHtml(p.label)}">
                    <span class="doc-name">${escapeHtml(p.base)}</span>
                </button></div>`;
        });
        return dirs.join('') + files.join('');
    }
    function folderBlock(folder) {
        const label = escapeHtml(folder.split(/[\\/]/).filter(Boolean).pop() || folder);
        const open = !collapsed.has(folder);
        const pdfs = folderFiles[folder] || [];
        const rows = !open ? '' : pdfs.length ? treeRows(folderTree(pdfs), folder, 1)
            : '<p class="doc-note">這個資料夾沒有 PDF。</p>';
        return `<div class="side-group">
            <button class="side-group-name" data-toggle-folder="${escapeHtml(folder)}" title="${escapeHtml(folder)}">${open ? '▾' : '▸'} ${label}</button>
            <button class="doc-action" style="opacity:1" data-close-folder="${escapeHtml(folder)}" title="關閉資料夾">×</button>
        </div>${rows}`;
    }
    function renderSidebar() {
        $('file-actions').hidden = sideView !== 'files';
        $('history-head').hidden = sideView === 'files';
        $('side-title').textContent = { annotations: '註解列表', bookmarks: '書籤與目錄' }[sideView] || '歷史管理';
        $('open-bookmarks').classList.toggle('active', sideView === 'bookmarks');
        const { files = [], folders = [] } = app.state;
        if (sideView === 'annotations') {
            $('doc-list').innerHTML = annotationRows();
        } else if (sideView === 'bookmarks') {
            $('doc-list').innerHTML = bookmarkRows();
            $('doc-list').querySelector('.bookmark-input')?.focus();
            if (focusOutline !== null) {
                $('doc-list').querySelector(`[data-outline-input="${focusOutline}"]`)?.select();
                focusOutline = null;
            }
        } else if (sideView === 'files') {
            const open = files.map((n) => app.docs.find((d) => d.name === n)).filter(Boolean)
                .map((d) => docRow(d, `<button class="doc-action" data-close-file="${escapeHtml(d.name)}" title="關閉（保留在歷史）">×</button>`));
            $('doc-list').innerHTML = (open.join('') + folders.map(folderBlock).join(''))
                || '<p class="doc-note">開啟檔案或資料夾開始閱讀；看過的文件在左下角設定的「歷史管理」。</p>';
        } else {
            $('doc-list').innerHTML = app.docs.map((d) =>
                docRow(d, `<button class="doc-action" data-delete="${escapeHtml(d.name)}" title="刪除翻譯">刪除</button>`)).join('')
                || '<p class="doc-note">還沒有文件。</p>';
        }
        const used = Math.round(app.usage / 1000), limit = Math.round(app.settings.monthly_chars / 1000);
        $('usage').textContent = `粗翻 ${used}k / ${limit}k｜細翻：${MODE_LABELS[currentMode()]}`;
        renderSettings();
    }
    async function refresh() {
        try {
            app = await api('/api/state');
            renderSidebar();
            clearTimeout(refresh.timer);
            refresh.timer = setTimeout(refresh, 15000);
        } catch (e) {
            notify(`無法連線到本機服務：${e.message}`);
        }
    }
    // 同時開好幾個分頁時，一個分頁改了設定或側邊欄，其他分頁立刻重新讀取（不必等 15 秒的 refresh）
    const peers = 'BroadcastChannel' in window ? new BroadcastChannel('paperai') : null;
    function announce() { peers?.postMessage('changed'); }
    if (peers) peers.onmessage = () => refresh();
    // 只送增減（open_files、close_files、open_folders、close_folders），伺服器合併後回傳最新清單；
    // 送整份清單會讓別的分頁手上的舊清單蓋掉這個分頁的變動
    async function saveWorkspace(changes) {
        try {
            Object.assign(app.state, await api('/api/workspace', changes));
            announce();
        } catch (e) { notify(e.message); }
        renderSidebar();
    }
    function keepOpen(name) {
        if (!app.state.files.includes(name)) app.state.files.push(name);
        saveWorkspace({ open_files: [name] });
    }
    async function loadFolders() {
        await Promise.all(app.state.folders.map(async (folder) => {
            try { folderFiles[folder] = (await api(`/api/folder?path=${encodeURIComponent(folder)}`)).pdfs; }
            catch (e) { folderFiles[folder] = []; }
        }));
        renderSidebar();
    }
    $('doc-list').addEventListener('click', async (e) => {
        const target = e.target.closest('button');
        if (!target) return;
        const { doc, path, closeFile, closeFolder, toggleFolder, toggleDir, delete: remove } = target.dataset;
        if (toggleDir) {
            expanded.has(toggleDir) ? expanded.delete(toggleDir) : expanded.add(toggleDir);
            renderSidebar();
        }
        if (doc) { keepOpen(doc); openDoc(doc); }
        if (path) {
            try {
                const { name } = await api('/api/docs', { path });
                await refresh();
                await loadFolders();  // 同名 PDF 的文件名稱在開啟後才確定
                openDoc(name);
            } catch (err) { notify(err.message); }
        }
        if (closeFile) {
            app.state.files = app.state.files.filter((n) => n !== closeFile);
            if (current?.name === closeFile) {
                showEmpty();
                api('/api/state', { last: '' }).catch(() => {});
            }
            saveWorkspace({ close_files: [closeFile] });
        }
        if (closeFolder) {
            app.state.folders = app.state.folders.filter((f) => f !== closeFolder);
            saveWorkspace({ close_folders: [closeFolder] });
        }
        if (toggleFolder) {
            collapsed.has(toggleFolder) ? collapsed.delete(toggleFolder) : collapsed.add(toggleFolder);
            renderSidebar();
        }
        if (remove) startDelete(remove);
    });
    $('history-back').addEventListener('click', () => {
        sideView = 'files';
        renderSidebar();
    });
    $('toggle-sidebar').addEventListener('click', () => {
        document.body.classList.toggle('side-closed');
        fitPages();
    });
    $('open-file').addEventListener('click', async () => {
        try {
            const { paths } = await api('/api/pick', { kind: 'pdf' });
            const names = [];
            for (const path of paths) names.push((await api('/api/docs', { path })).name);
            const name = names.at(-1);
            if (!name) return;
            await api('/api/workspace', { open_files: names });
            await refresh();
            announce();
            openDoc(name);
        } catch (e) { notify(e.message); }
    });
    $('open-folder').addEventListener('click', async () => {
        try {
            const { paths } = await api('/api/pick', { kind: 'folder' });
            if (!paths.length || app.state.folders.includes(paths[0])) return;
            app.state.folders.push(paths[0]);
            await saveWorkspace({ open_folders: [paths[0]] });
            loadFolders();
        } catch (e) { notify(e.message); }
    });

    // ---------- 設定選單與設置 ----------
    const MODE_LABELS = { auto: '自動', ctrl: '按 Ctrl 才翻', parse: '只解析', ahead: '背景預先處理', off: '關閉' };
    // 說明用白話寫：第一句是做什麼（也當按鈕的滑鼠提示），後面是適合誰與注意事項。滑鼠移到按鈕上時下方換成那個模式的說明。
    const MODE_HINTS = {
        auto: '看到哪一頁，就把那一頁翻成通順的中文（細翻，用這台電腦的顯示卡）。適合：一般閱讀。',
        ctrl: '平常不翻；按 Ctrl 的那一段才翻：先出現 Google 粗翻，等一下自動換成細翻。適合：只想看懂其中幾段。',
        parse: '不翻譯，只把看到的頁整理成文字和公式，讓「擷取內容」拿得到正確的公式（可以貼給 Claude）。按 Ctrl 只有 Google 粗翻（照常計費）；已翻好的細翻照常顯示。',
        ahead: '和「自動」一樣看到哪翻到哪，而且你沒在等的時候，電腦會先把後面的頁整理好，之後翻到那些頁就不用等解析。'
            + '背景只做整理：把整本整理成文字和公式（解析；掃描頁同時辨識文字，也就是 OCR），不會在背景翻譯；細翻還是只翻你看到的頁。'
            + '適合：要讀很長的書，而且願意讓筆電一直跑。\n'
            + '你正在看的頁永遠優先（最多等手上那一段，約半分鐘）。只處理開著的文件；不會在背景用 Google 粗翻，不花額度。'
            + '顯示卡會長時間運作，筆電較熱也較耗電。整本解析完並通過檢查後就自動停下（重新解析某段或重新製作 OCR 後會再檢查）。\n'
            + '工具列頁碼左邊的圓點是這一頁的進度：紅＝還沒處理、黃＝已辨識文字（OCR）、綠＝已解析、灰＝整本完成；滑鼠移上去看整本進度。',
        off: '完全不用顯示卡：不解析、不細翻。按 Ctrl 仍有 Google 粗翻，已翻好的細翻照常顯示。適合：省電，或顯示卡要做別的事。',
    };
    let hoveredMode = null;  // 側邊欄每隔幾秒重畫一次（renderSettings），滑鼠還停在按鈕上時說明不能被換回去
    function modeHint() {
        return hoveredMode ? `「${MODE_LABELS[hoveredMode]}」：${MODE_HINTS[hoveredMode]}` : MODE_HINTS[currentMode()];
    }
    document.querySelectorAll('#fine-modes button').forEach((b) => {
        b.title = MODE_HINTS[b.dataset.mode].split('。')[0] + '。';
        b.addEventListener('mouseenter', () => { hoveredMode = b.dataset.mode; $('mode-hint').textContent = modeHint(); });
        b.addEventListener('mouseleave', () => { hoveredMode = null; $('mode-hint').textContent = modeHint(); });
    });
    const SETTING_INPUTS = { 'set-lookahead': 'lookahead', 'set-model': 'model', 'set-monthly': 'monthly_chars',
                             'set-idle': 'marker_idle_minutes', 'set-timeout': 'chunk_timeout_minutes',
                             'set-zoom-speed': 'zoom_sensitivity', 'set-zoom-settle': 'zoom_settle_ms',
                             'set-font-max': 'overlay_font_max', 'set-font-min': 'overlay_font_min' };
    function currentMode() {
        return app.settings.doc_modes[current?.name] ?? app.settings.fine_mode;
    }
    function renderSettings() {
        const mode = currentMode();
        const scope = current && app.settings.doc_modes[current.name] ? 'doc' : 'all';
        document.querySelectorAll('#fine-modes button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
        document.querySelectorAll('#mode-scope button').forEach((b) => b.classList.toggle('active', b.dataset.scope === scope));
        document.querySelector('#mode-scope [data-scope="doc"]').disabled = !current;
        $('mode-hint').textContent = modeHint();
        $('scope-hint').textContent = current ? $('doc-title').textContent : '開啟文件後才能單獨設定。';
        $('rebuild-ocr').disabled = !current?.pdf || ocrRunning;
        $('usage-detail').textContent = `本月 ${app.usage.toLocaleString()} / ${app.settings.monthly_chars.toLocaleString()} 字元`;
        Object.entries(SETTING_INPUTS).forEach(([id, key]) => {
            if (document.activeElement !== $(id)) $(id).value = app.settings[key];
        });
    }
    async function saveSettings(changes, url = '/api/settings') {
        try {
            app.settings = await api(url, changes);
            announce();
            lastReported = null;  // 重新回報目前頁，新的模式與預先頁數才會生效
            reportPosition();
            if ('overlay_font_max' in changes || 'overlay_font_min' in changes) pagesBox.querySelectorAll('.overlay').forEach(fitOverlay);
        } catch (e) { notify(e.message); }
        renderSidebar();
    }
    async function loadModels() {
        const select = $('set-model');
        let models = [];
        try { models = (await api('/api/models')).models; }
        catch (e) { notify(e.message); }
        const names = [...new Set([app.settings.model, ...models])];
        select.innerHTML = names.map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join('');
        select.value = app.settings.model;
    }

    let flyoutTimer = null;
    function showFlyout(open) {
        clearTimeout(flyoutTimer);
        $('settings-flyout').hidden = !open;
        $('settings-button').setAttribute('aria-expanded', open);
    }
    $('settings-menu').addEventListener('mouseenter', () => showFlyout(true));
    $('settings-menu').addEventListener('mouseleave', () => {
        flyoutTimer = setTimeout(() => showFlyout(false), 300);
    });
    $('settings-menu').addEventListener('focusout', (e) => {
        if (!$('settings-menu').contains(e.relatedTarget)) showFlyout(false);
    });
    $('settings-button').addEventListener('click', () => showFlyout(true));
    $('open-history').addEventListener('click', () => {
        showFlyout(false);
        sideView = 'history';
        renderSidebar();
    });
    $('open-annotations').addEventListener('click', () => {
        showFlyout(false);
        sideView = 'annotations';
        renderSidebar();
    });
    $('open-translation').addEventListener('click', () => {
        showFlyout(false);
        $('settings-panel').hidden = false;
        renderSettings();
        loadModels();
    });
    $('settings-close').addEventListener('click', () => { $('settings-panel').hidden = true; });
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        showFlyout(false);
        $('settings-panel').hidden = true;
    });
    $('fine-modes').addEventListener('click', (e) => {
        const { mode } = e.target.dataset;
        if (!mode) return;
        if (current && app.settings.doc_modes[current.name]) saveSettings({ mode }, `${docApi(current.name)}/mode`);
        else saveSettings({ fine_mode: mode });
    });
    $('mode-scope').addEventListener('click', (e) => {
        const { scope } = e.target.dataset;
        if (!scope || !current) return;
        saveSettings({ mode: scope === 'doc' ? currentMode() : null }, `${docApi(current.name)}/mode`);
    });
    Object.entries(SETTING_INPUTS).forEach(([id, key]) => $(id).addEventListener('change', () => {
        const value = $(id).value;
        if (!$(id).checkValidity()) { notify(`請輸入 ${$(id).min}–${$(id).max} 之間的整數`); return; }
        saveSettings({ [key]: key === 'model' ? value : Number(value) });
    }));
    $('settings-reset').addEventListener('click', () => saveSettings({ ...app.defaults }));
    // 重新製作 OCR 並覆蓋原始 PDF：會改動使用者的檔案，按兩次才執行；完成後重新開啟文件（閱讀位置會保留）
    function setOcrButton(text, armed = false) {
        $('rebuild-ocr').textContent = text;
        $('rebuild-ocr').classList.toggle('armed', armed);
    }
    $('rebuild-ocr').addEventListener('click', async () => {
        if (!current?.pdf || ocrRunning) return;
        const name = current.name;
        if (ocrArmed !== name) {
            ocrArmed = name;
            setOcrButton(`確定覆蓋？再按一次（約 ${Math.ceil(current.pdf.numPages * 3 / 60)} 分鐘內）`, true);
            setTimeout(() => { if (ocrArmed === name && !ocrRunning) { ocrArmed = null; setOcrButton('重新製作 OCR 並覆蓋原始 PDF'); } }, 4000);
            return;
        }
        ocrArmed = null;
        ocrRunning = true;
        $('rebuild-ocr').disabled = true;
        setOcrButton('辨識中…（請不要關閉）');
        try {
            const res = await api(`${docApi(name)}/rebuild-ocr`, {});
            if (current?.name === name) {
                closeDoc();
                await openDoc(name);
            }
            notify(`已重新製作 ${res.rebuilt} 頁的文字層${res.skipped ? `（${res.skipped} 頁不是掃描頁，保留原文字）` : ''}；原檔備份在 output 資料夾`);
        } catch (e) { notify(`沒有覆蓋：${e.message}`); }
        ocrRunning = false;
        $('rebuild-ocr').disabled = false;
        setOcrButton('重新製作 OCR 並覆蓋原始 PDF');
    });

    // ---------- 刪除翻譯：預覽 → 說明 → 確認 ----------
    let deleting = null;
    async function startDelete(name) {
        const doc = app.docs.find((d) => d.name === name);
        deleting = name;
        $('delete-title').textContent = docLabel(doc);
        $('delete-step-1').hidden = false;
        $('delete-step-2').hidden = true;
        $('delete-next').hidden = false;
        $('delete-confirm').hidden = true;
        $('delete-canvas').hidden = !doc.has_pdf;
        $('delete-no-pdf').hidden = doc.has_pdf;
        $('delete-modal').hidden = false;
        if (!doc.has_pdf) return;
        try {
            await ensurePdfJs();
            const pdf = await pdfjsLib.getDocument({ url: `${docApi(name)}/source.pdf`, ...PDF_OPTIONS }).promise;
            const info = await api(`${docApi(name)}/info`);
            const page = await pdf.getPage(info.pages[0] + 1);
            const viewport = page.getViewport({ scale: 1 });
            const canvas = $('delete-canvas');
            canvas.width = viewport.width;
            canvas.height = viewport.height;
            await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
            pdf.destroy();
        } catch (e) {
            $('delete-canvas').hidden = true;
            $('delete-no-pdf').hidden = false;
        }
    }
    function endDelete() {
        deleting = null;
        $('delete-modal').hidden = true;
    }
    $('delete-cancel').addEventListener('click', endDelete);
    $('delete-next').addEventListener('click', async () => {
        const doc = app.docs.find((d) => d.name === deleting);
        $('delete-name').textContent = docLabel(doc);
        $('delete-size').textContent = '計算中';
        $('delete-step-1').hidden = true;
        $('delete-step-2').hidden = false;
        $('delete-next').hidden = true;
        $('delete-confirm').hidden = false;
        try {
            const size = await api(`${docApi(deleting)}/storage`);
            $('delete-size').textContent = `${size.files} 個檔案，${size.mb} MB`;
        } catch (e) { $('delete-size').textContent = '大小未知'; }
    });
    $('delete-confirm').addEventListener('click', async () => {
        const name = deleting;
        try {
            const res = await fetch(docApi(name), { method: 'DELETE' });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
            if (current?.name === name) showEmpty();
            notify('已刪除翻譯資料，原始 PDF 保留');
            await refresh();
            announce();
        } catch (e) { notify(e.message); }
        endDelete();
    });

    // ---------- PDF 頁面 ----------
    let zoom = 1;
    let pinch = null;  // 縮放手勢進行中：{ from: 開始時的倍率, x, y: 手勢起點 }
    let pinchTimer = null;
    const FIT_WIDTH = 900;  // 100% 時的頁寬上限，寬螢幕才不會把頁面放得太大

    function pageWidth() {
        return Math.round(Math.min(viewer.clientWidth - 24, FIT_WIDTH) * zoom);
    }
    // 大文件（上千頁）要注意：迴圈裡只寫樣式、不讀尺寸。寫完馬上讀 clientWidth 之類會強迫瀏覽器
    // 每頁重算一次整份版面，Arfken 全本 1199 頁放大一次卡 13 秒；先算好寬度再一次寫完只要幾十毫秒
    function fitPages() {
        if (document.body.classList.contains('notes-max')) return;  // 解說放大時 PDF 隱藏、寬度是 0，還原時再排
        const anchor = currentPage(), anchorHolder = holderOf(anchor);
        const line = viewer.scrollTop + viewer.clientHeight / 3;  // currentPage 的判斷線，放大前後讓它停在同一點
        const ratio = anchorHolder ? Math.min(Math.max((line - anchorHolder.offsetTop) / anchorHolder.clientHeight, 0), 1) : 0;
        const width = pageWidth();
        pagesBox.querySelectorAll('.pdf-page').forEach((holder) => {
            const ratio = width / (parseFloat(holder.style.width) || width);
            holder.style.width = `${width}px`;
            holder.style.height = `${width / Number(holder.dataset.aspect)}px`;
            if (!holder.dataset.rendered) return;  // 沒畫過的頁不用動，進入畫面時觀察器自然會觸發
            delete holder.dataset.rendered;
            holder.renderGen = (holder.renderGen || 0) + 1;  // 讓還在進行的舊渲染作廢
            holder.renderTask?.cancel();
            // 舊的 canvas 留著（CSS 會拉伸到新尺寸），新的畫好才換掉，畫面不會閃白；
            // PDF.js 文字層的位置用 --scale-factor 算，跟著改就能先對齊
            holder.querySelectorAll('.textLayer:not(.ocr-text)').forEach((layer) =>
                layer.style.setProperty('--scale-factor', parseFloat(layer.style.getPropertyValue('--scale-factor')) * ratio));
            lazy.unobserve(holder);
            lazy.observe(holder);
        });
        pagesBox.querySelectorAll('.overlay').forEach(fitOverlay);
        $('zoom-label').textContent = `${Math.round(zoom * 100)}%`;
        if (anchorHolder) viewer.scrollTop = anchorHolder.offsetTop + anchorHolder.clientHeight * ratio - viewer.clientHeight / 3;
        else scrollToPage(anchor);
    }

    async function renderPage(holder) {
        if (holder.dataset.rendered || !current) return;
        holder.dataset.rendered = '1';
        const owner = current, gen = holder.renderGen || 0;
        const stale = () => current !== owner || (holder.renderGen || 0) !== gen;
        const page = await owner.pdf.getPage(Number(holder.dataset.page) + 1);
        if (stale()) return;
        const cssScale = holder.clientWidth / page.getViewport({ scale: 1 }).width;
        const viewport = page.getViewport({ scale: cssScale * (window.devicePixelRatio || 1) });
        // 新的 canvas 先在畫面外畫好，再換掉舊的（放大縮小時舊圖一直顯示，不會閃）
        const canvas = document.createElement('canvas');
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        holder.renderTask = page.render({ canvasContext: canvas.getContext('2d'), viewport });
        try { await holder.renderTask.promise; }
        catch (e) { return; }  // 放大縮小時被取消
        finally { if (!stale()) holder.renderTask = null; }
        if (stale()) return;
        holder.querySelectorAll('canvas').forEach((old) => old.remove());
        holder.prepend(canvas);

        const oldLayers = [...holder.querySelectorAll('.textLayer')];
        const layer = document.createElement('div');
        layer.className = 'textLayer';
        layer.style.setProperty('--scale-factor', cssScale);
        layer.style.visibility = 'hidden';
        canvas.after(layer);
        const textContentSource = await page.getTextContent();
        if (stale()) { layer.remove(); return; }
        await pdfjsLib.renderTextLayer({
            textContentSource, container: layer,
            viewport: page.getViewport({ scale: cssScale }), textDivs: [],
        }).promise;
        if (stale()) { layer.remove(); return; }
        bindTextLayer(layer);
        oldLayers.forEach((old) => old.remove());  // OCR 層也一起換，ensureOcrLayer 會依新尺寸重建
        layer.style.visibility = '';
        schedulePaint();
        renderLinks(holder, page, owner).catch(() => {});

        ensureOcrLayer(holder);
    }

    // ---------- PDF 內建連結 ----------
    // 連結層用頁面比例定位，放大縮小不必重建；每頁只建一次。內部連結（目錄、引用、公式編號）捲到目的地，
    // 外部連結只開 http(s) 與 mailto，用新分頁並切斷 opener
    async function renderLinks(holder, page, owner) {
        if (holder.querySelector('.link-layer')) return;
        const annots = await page.getAnnotations({ intent: 'display' });
        if (current !== owner || holder.querySelector('.link-layer')) return;
        const links = annots.filter((a) => a.subtype === 'Link' && (a.dest || a.url || a.unsafeUrl || a.action));
        if (!links.length) return;
        const view = page.getViewport({ scale: 1 });
        const layer = document.createElement('div');
        layer.className = 'link-layer';
        for (const link of links) {
            const [x0, y0, x1, y1] = view.convertToViewportRectangle(link.rect);
            const a = document.createElement('a');
            Object.assign(a.style, {
                left: `${Math.min(x0, x1) / view.width * 100}%`, top: `${Math.min(y0, y1) / view.height * 100}%`,
                width: `${Math.abs(x1 - x0) / view.width * 100}%`, height: `${Math.abs(y1 - y0) / view.height * 100}%`,
            });
            // doi: 開頭的（期刊論文的參考文獻常見）換成 doi.org 網址；其他協定（file:、javascript: 等）不開
            let url = link.url || link.unsafeUrl;
            if (url && /^doi:/i.test(url)) url = `https://doi.org/${url.replace(/^doi:\s*/i, '')}`;
            if (url) {
                if (!/^(https?:|mailto:)/i.test(url)) continue;
                a.href = url;
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                a.title = url;
            } else {
                a.href = '#';
                a.title = '跳到連結的位置';
                a.addEventListener('click', (e) => { e.preventDefault(); followLink(owner, link, Number(holder.dataset.page)); });
            }
            a.draggable = false;
            // 不往下傳：否則文件層的 mouseup 會開標記選單、mousedown 會開始選字或框選
            a.addEventListener('mousedown', (e) => e.stopPropagation());
            a.addEventListener('mouseup', (e) => e.stopPropagation());
            layer.append(a);
        }
        holder.append(layer);
    }

    // 目的地（具名或陣列）換成 { page, y }，y 是頁高比例；目錄與連結共用
    async function destSpot(owner, dest) {
        if (typeof dest === 'string') dest = await owner.pdf.getDestination(dest);
        if (!Array.isArray(dest)) return null;
        const page = typeof dest[0] === 'number' ? dest[0] : await owner.pdf.getPageIndex(dest[0]);
        const kind = dest[1]?.name;
        const top = kind === 'XYZ' ? dest[3] : (kind === 'FitH' || kind === 'FitBH') ? dest[2] : kind === 'FitR' ? dest[5] : null;
        let y = 0;
        if (typeof top === 'number') {
            const view = await pageView(owner, page);
            y = Math.min(Math.max(1 - top / view.height, 0), 1);
        }
        return { page, y };
    }

    let linkBack = null;  // 點內部連結前的位置，「回到連結處」用
    async function followLink(owner, link, fromPage) {
        let spot = null;
        try {
            if (link.dest) spot = await destSpot(owner, link.dest);
            else if (link.action === 'NextPage') spot = { page: fromPage + 1, y: 0 };
            else if (link.action === 'PrevPage') spot = { page: fromPage - 1, y: 0 };
            else if (link.action === 'FirstPage') spot = { page: owner.pages[0], y: 0 };
            else if (link.action === 'LastPage') spot = { page: owner.pages[owner.pages.length - 1], y: 0 };
        } catch (e) { /* 壞掉的目的地 */ }
        if (current !== owner) return;
        if (!spot) { notify('這個連結的目的地無法解析'); return; }
        if (!holderOf(spot.page)) { notify('連結的目的地不在目前開啟的範圍內'); return; }
        linkBack = { owner, top: viewer.scrollTop };
        scrollToSpot(spot.page, spot.y);
        $('link-back').hidden = false;
    }
    function goLinkBack() {
        if (!linkBack || linkBack.owner !== current) { $('link-back').hidden = true; return; }
        viewer.scrollTop = linkBack.top;
        linkBack = null;
        $('link-back').hidden = true;
    }
    $('link-back').addEventListener('click', goLinkBack);
    document.addEventListener('keydown', (e) => {
        if (e.altKey && e.key === 'ArrowLeft' && linkBack && !e.target.closest?.('input, textarea, [contenteditable]')) {
            e.preventDefault();
            goLinkBack();
        }
    });

    // 掃描頁：捲動停下後，只替目前頁與前後各一頁做 OCR。捲動途中經過的頁不做，
    // 否則上百頁排隊，佔滿伺服器的工作執行緒，按 Ctrl 的翻譯請求要等好幾分鐘
    let settledPage = null;
    async function ensureOcrLayer(holder) {
        const page = Number(holder.dataset.page);
        const canvas = holder.querySelector('canvas');
        // 頁面還在渲染（沒有 .textLayer）時先跳過，renderPage 完成後會再呼叫
        if (!canvas || !holder.querySelector('.textLayer') || holder.querySelector('.ocr-text')
            || settledPage === null || Math.abs(page - settledPage) > 1) return;
        const owner = current;
        const data = await pageData(page).catch(() => null);
        if (data?.ocr_lines?.length && current === owner && holder.contains(canvas) && !holder.querySelector('.ocr-text')) {
            renderOcrLayer(holder, data.ocr_lines);
        }
    }

    // 掃描頁沒有文字層：用 OCR 的文字行建一層透明文字，才能選取、複製、查詢與擷取
    function renderOcrLayer(holder, lines) {
        holder.querySelector('.ocr-text')?.remove();
        const layer = document.createElement('div');
        layer.className = 'textLayer ocr-text';
        holder.querySelector('.textLayer').after(layer);
        const width = holder.clientWidth, height = holder.clientHeight;
        // 逐字放（pieces：單字帶空格、寬度到下一個字的開頭）；整行拉寬時行中間的字會偏半個字母，選字對不準。
        // 先全部放進去再一次量寬度，逐個量會每個字都強迫重算版面
        const spans = [];
        lines.forEach((line) => {
            (line.pieces?.length ? line.pieces : [{ text: line.text, left: line.left, width: line.width }]).forEach((piece) => {
                const span = document.createElement('span');
                span.textContent = piece.text;
                Object.assign(span.style, { left: `${piece.left}%`, top: `${line.top}%`,
                                            fontSize: `${line.height / 100 * height * 0.85}px` });
                layer.append(span);
                spans.push([span, piece.width / 100 * width]);
            });
            layer.append(document.createElement('br'));
        });
        const naturals = spans.map(([span]) => span.getBoundingClientRect().width);
        spans.forEach(([span, target], i) => { if (naturals[i]) span.style.transform = `scaleX(${target / naturals[i]})`; });
        bindTextLayer(layer);
        schedulePaint();
    }

    // ---------- 選取：終點固定與反白色塊 ----------
    // 終點固定（PDF.js 4.x TextLayerBuilder 的作法，移植到 3.11 的 renderTextLayer）：每個文字層有一個 endOfContent。
    // 拖曳時把它移到 DOM 中目前終點 span 的後面（往回拖時放在起點前），並撐滿整層；滑鼠落在空白處時就落在它上面，
    // 終點留在原處。沒有它時 Chrome 會把終點放到「子節點之間」的某個位置，常在別欄別行，反白一直跳。Firefox 原生就處理得好。
    const textLayers = new Map();  // 文字層 → endOfContent
    const firefox = CSS.supports('-moz-user-select', 'none');
    function bindTextLayer(layer) {
        const end = document.createElement('div');
        end.className = 'endOfContent';
        layer.append(end);
        layer.addEventListener('mousedown', () => layer.classList.add('selecting'));
        textLayers.set(layer, end);
    }
    function resetTextLayers() {
        textLayers.forEach((end, layer) => {
            if (!layer.isConnected) { textLayers.delete(layer); return; }  // 縮放、換 OCR 層或關閉文件後留下的舊層
            layer.append(end);
            layer.classList.remove('selecting');
        });
    }
    let pointerDown = false, prevRange = null;
    document.addEventListener('pointerdown', () => { pointerDown = true; });
    document.addEventListener('pointerup', () => { pointerDown = false; resetTextLayers(); });
    window.addEventListener('blur', () => { pointerDown = false; resetTextLayers(); });
    document.addEventListener('keyup', () => { if (!pointerDown) resetTextLayers(); });
    document.addEventListener('selectionchange', () => {
        const sel = document.getSelection();
        if (!sel.rangeCount) { resetTextLayers(); return; }
        const range = sel.getRangeAt(0);
        textLayers.forEach((end, layer) => {
            if (!layer.isConnected) textLayers.delete(layer);
            else if (range.intersectsNode(layer)) layer.classList.add('selecting');
            else { layer.append(end); layer.classList.remove('selecting'); }
        });
        if (!firefox) {
            const modifyStart = prevRange && (range.compareBoundaryPoints(Range.END_TO_END, prevRange) === 0
                                              || range.compareBoundaryPoints(Range.START_TO_END, prevRange) === 0);
            let anchor = modifyStart ? range.startContainer : range.endContainer;
            if (anchor.nodeType === Node.TEXT_NODE) anchor = anchor.parentNode;
            const layer = anchor.parentElement?.closest('.textLayer');
            const end = textLayers.get(layer);
            if (end && anchor !== end) anchor.parentElement.insertBefore(end, modifyStart ? anchor : anchor.nextSibling);
        }
        prevRange = range.cloneRange();
        selectDebug?.step(sel);
    });

    // 反白色塊：原生 ::selection 設成透明，改畫逐行合併的色塊（.sel-paint，在文字層之上、不接收滑鼠）。
    // 原生反白只畫在每個字框上：PDF 常把左右對齊的行拆成「單字＋自然寬度的空格」，字距撐大處留白；
    // span 高度只有一個字高，行與行之間有縫；上下標高低不齊。只畫畫面附近的頁，捲動時補畫。
    let paintQueued = false;
    function schedulePaint() {
        if (paintQueued) return;
        paintQueued = true;
        requestAnimationFrame(() => { paintQueued = false; paintSelection(); });
    }
    document.addEventListener('selectionchange', schedulePaint);
    viewer.addEventListener('scroll', () => { if (!document.getSelection().isCollapsed) schedulePaint(); }, { passive: true });
    function paintSelection() {
        pagesBox.querySelectorAll('.sel-paint').forEach((p) => { if (p.firstChild) p.replaceChildren(); });
        const sel = document.getSelection();
        if (!sel.rangeCount || sel.isCollapsed) return;
        const range = sel.getRangeAt(0);
        const view = viewer.getBoundingClientRect();
        for (const holder of pagesBox.querySelectorAll('.pdf-page')) {
            if (!range.intersectsNode(holder)) continue;
            const box = holder.getBoundingClientRect();
            if (box.bottom < view.top - view.height || box.top > view.bottom + view.height) continue;
            const paint = holder.querySelector('.sel-paint');
            for (const ln of selectionLines(range, holder)) {
                const el = document.createElement('div');
                // 用頁面比例，縮放時跟著頁框伸縮
                Object.assign(el.style, { left: `${(ln.l - box.left) / box.width * 100}%`, top: `${(ln.t - box.top) / box.height * 100}%`,
                                          width: `${(ln.r - ln.l) / box.width * 100}%`, height: `${(ln.b - ln.t) / box.height * 100}%` });
                paint.append(el);
            }
        }
    }

    // 一頁裡被選到的文字，逐行合併成框（client 座標）。反白色塊與標記共用，畫出來的就是存成標記的範圍。
    // 規則都是實測幾份 PDF 調出來的，改之前用 polar disks、舊 OCR 的 PRL 48.714、含公式的 PRL 94.214101 比較：
    // - 空白與寬度 0 的 span 也要算（公式符號沒有 Unicode 時 PDF.js 量不出寬度），它們標出那裡有字，字距才接得起來
    // - 舊 OCR 文字層常有辨識錯的字元，字框高好幾行；高於中位數 SELECT_TALL 倍的不分行也不畫，否則會把上下行併成一行
    // - 分行看中心點離該行基準中心的距離，基準不隨併入的字擴大（避免一行一行連鎖吸進來）
    // - 同一行取主體字（寬度總和最大的字高）的上下緣，上下標不撐高整行；字距不超過 SELECT_GAP 倍行高才相連（避免跨欄）
    // - 上下相鄰、水平重疊的兩行，縫小於半個行高（或已經疊在一起）就各補到中線
    const SELECT_TALL = 1.8, SELECT_GAP = 1.5;
    function selectionLines(range, holder) {
        let rects = [];
        for (const span of holder.querySelectorAll('.textLayer span')) {
            const text = span.firstChild;
            if (!text || text.nodeType !== Node.TEXT_NODE || !range.intersectsNode(text)) continue;
            const r = document.createRange();
            r.selectNodeContents(text);
            if (range.compareBoundaryPoints(Range.START_TO_START, r) > 0) r.setStart(range.startContainer, range.startOffset);
            if (range.compareBoundaryPoints(Range.END_TO_END, r) < 0) r.setEnd(range.endContainer, range.endOffset);
            // 左右取選到的那一段，上下取 span 的框（line-height 1，等於 PDF 的字級）；Range 的高度是備用字型的
            // 整個字身，約 1.45 倍，OCR 層會比行距還高、上下行疊在一起
            const b = r.getBoundingClientRect(), s = span.getBoundingClientRect();
            if (s.height >= 0.5) rects.push({ l: b.left, t: s.top, r: b.right, b: s.bottom, h: s.height, w: b.width });
        }
        if (!rects.length) return [];
        const hs = rects.map((r) => r.h).sort((a, b) => a - b);
        const med = hs[Math.floor(hs.length / 2)];
        rects = rects.filter((r) => r.h <= SELECT_TALL * med).sort((a, b) => (a.t + a.b) / 2 - (b.t + b.b) / 2 || a.l - b.l);
        const rows = [];
        for (const r of rects) {
            const c = (r.t + r.b) / 2;
            const row = rows.find((w) => Math.abs(c - w.c) < 0.5 * med);
            if (row) row.items.push(r);
            else rows.push({ c, items: [r] });
        }
        const lines = [];
        for (const row of rows) {
            const byH = new Map();
            row.items.forEach((r) => { const k = Math.round(r.h); byH.set(k, (byH.get(k) || 0) + r.w); });
            const h = [...byH.entries()].sort((a, b) => b[1] - a[1])[0][0];
            const main = row.items.find((r) => Math.round(r.h) === h);
            row.items.sort((a, b) => a.l - b.l);
            let cur = null;
            for (const r of row.items) {
                if (cur && r.l - cur.r <= SELECT_GAP * (main.b - main.t)) cur.r = Math.max(cur.r, r.r);
                else { cur = { l: r.l, r: r.r, t: main.t, b: main.b }; lines.push(cur); }
            }
        }
        lines.sort((a, b) => a.t - b.t);
        for (const a of lines) {
            const next = lines.filter((b) => b.t > a.t + 0.5 * (a.b - a.t) && Math.min(a.r, b.r) - Math.max(a.l, b.l) > 0).sort((x, y) => x.t - y.t)[0];
            if (next && next.t - a.b < 0.5 * (a.b - a.t)) { const mid = (a.b + next.t) / 2; a.b = mid; next.t = mid; }
        }
        return lines.filter((ln) => ln.r - ln.l >= 1);
    }

    // 除錯：在主控台執行 paperaiSelectDebug(true) 開啟（存在 localStorage，重新整理後仍有效），false 關閉。
    // 拖曳時用紅點標出選取終點，放開後在主控台列出這次拖曳的「跳動」（終點一步移動的距離比滑鼠多 3 個行高以上）、
    // 「落空」（終點不在文字 span 裡）與最後的選取字數，用來比較改動前後選字是否穩定
    let selectDebug = null;
    window.paperaiSelectDebug = (on) => {
        localStorage.setItem('paperaiSelectDebug', on ? '1' : '');
        selectDebug?.dot.remove();
        selectDebug = on ? makeSelectDebug() : null;
        return on ? '選取除錯已開啟' : '選取除錯已關閉';
    };
    function makeSelectDebug() {
        const dot = document.createElement('div');
        dot.className = 'select-debug-dot';
        dot.hidden = true;
        document.body.append(dot);
        let rec = null, mouse = { x: 0, y: 0 };
        document.addEventListener('pointermove', (e) => { mouse = { x: e.clientX, y: e.clientY }; });
        document.addEventListener('pointerdown', (e) => { rec = e.target.closest?.('#viewer') ? { events: 0, jumps: 0, misses: 0, maxExtra: 0, last: null } : null; });
        document.addEventListener('pointerup', () => {
            if (!rec || !selectDebug) return;
            const r = rec;
            rec = null;
            setTimeout(() => {
                dot.hidden = true;
                if (r.events) console.table({ 事件數: r.events, 跳動: r.jumps, 落空: r.misses, 終點多跳px: Math.round(r.maxExtra),
                                              選取字數: document.getSelection().toString().length });
            }, 0);
        });
        return {
            dot,
            step(sel) {
                if (!rec || !sel.focusNode) return;
                rec.events++;
                const span = sel.focusNode.nodeType === Node.TEXT_NODE ? sel.focusNode.parentElement : sel.focusNode;
                const inText = span?.tagName === 'SPAN' && span.closest('.textLayer');
                if (!inText) rec.misses++;
                const lineH = inText ? span.getBoundingClientRect().height || 12 : 12;
                const caret = document.createRange();
                try { caret.setStart(sel.focusNode, sel.focusOffset); } catch (e) { return; }
                const rect = caret.getClientRects()[0] || (span?.getBoundingClientRect?.());
                if (!rect) return;
                const x = rect.left, y = rect.top + rect.height / 2;
                Object.assign(dot.style, { left: `${x}px`, top: `${y}px` });
                dot.hidden = false;
                if (rec.last) {
                    const extra = Math.hypot(x - rec.last.x, y - rec.last.y) - Math.hypot(mouse.x - rec.last.mx, mouse.y - rec.last.my);
                    rec.maxExtra = Math.max(rec.maxExtra, extra);
                    if (extra > 3 * Math.max(lineH, 8)) rec.jumps++;
                }
                rec.last = { x, y, mx: mouse.x, my: mouse.y };
            },
        };
    }
    if (localStorage.getItem('paperaiSelectDebug')) selectDebug = makeSelectDebug();

    const lazy = new IntersectionObserver((entries) => {
        entries.forEach((en) => { if (en.isIntersecting) renderPage(en.target).catch(() => {}); });
    }, { root: viewer, rootMargin: '800px 0px' });

    function holderOf(page) { return pagesBox.querySelector(`.pdf-page[data-page="${page}"]`); }
    function scrollToPage(page) {
        const holder = holderOf(page);
        if (holder) viewer.scrollTop = holder.offsetTop - 12;
    }
    // 視窗上方 1/3 處所在的頁即為目前頁
    function currentPage() {
        const y = viewer.getBoundingClientRect().top + viewer.clientHeight / 3;
        const hit = [...pagesBox.querySelectorAll('.pdf-page')].find((el) => el.getBoundingClientRect().bottom >= y);
        return hit ? Number(hit.dataset.page) : (current?.pages[0] ?? 0);
    }

    async function ensurePdfJs() {
        if (window.pdfjsLib) return;
        await loadScript(PDFJS + 'pdf.min.js');
        pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.js';
    }

    async function openDoc(name, startPage = null) {
        if (current?.name === name) return;
        closeDoc();
        const owner = { name, pdf: null, pages: [], events: null, blocks: {}, views: {}, annotations: [], bookmarks: [], outline: null };
        current = owner;
        outlineOpen.clear();
        renamingBookmark = null;
        outlineEditing = false;
        renderSidebar();
        const doc = app.docs.find((d) => d.name === name);
        $('doc-title').textContent = doc?.title || name;
        $('empty').hidden = true;
        try {
            await ensurePdfJs();
            const info = await api(`${docApi(name)}/info`);
            // ?v= 是 PDF 的修改時間：重新製作 OCR 覆蓋原檔後，瀏覽器不會拿快取的舊檔
            owner.pdf = await pdfjsLib.getDocument({ url: `${docApi(name)}/source.pdf?v=${info.version}`, ...PDF_OPTIONS }).promise;
            if (current !== owner) { owner.pdf.destroy(); return; }
            owner.pages = info.pages;
            // 每頁用自己的寬高比（伺服器用 PyMuPDF 讀，整本幾百頁也只要幾十毫秒）；舊服務沒有 aspects 時退回第一頁
            const first = (await owner.pdf.getPage(info.pages[0] + 1)).getViewport({ scale: 1 });
            const fallback = first.width / first.height;
            const aspectOf = (p) => info.aspects?.[p] || fallback;
            pagesBox.innerHTML = info.pages.map((p) =>
                `<div class="pdf-page" data-page="${p}" data-aspect="${aspectOf(p)}"><div class="sel-paint"></div><div class="annot-layer"></div><div class="overlay-layer"></div><div class="note-marks"></div></div>`).join('');
            $('page-total').textContent = owner.pdf.numPages;
            pagesBox.querySelectorAll('.pdf-page').forEach((holder) => lazy.observe(holder));
            fitPages();
            scrollToPage(info.pages.includes(startPage) ? startPage : (app.state.positions?.[name] ?? info.pages[0]));
            reportPosition();
            connectEvents();
            loadAnnotations(owner);
            loadBookmarks(owner);
            loadNotes(true);
        } catch (e) {
            notify(`無法開啟：${e.message}`);
        }
    }
    function closeDoc() {
        if (!current) return;
        current.events?.close();
        current.pdf?.destroy();
        settledPage = null;
        linkBack = null;
        $('link-back').hidden = true;
        lazy.disconnect();  // 舊文件的頁面不再觀察，否則上千個節點會一直留在觀察器裡
        pagesBox.innerHTML = '';
        setStatus('');
        stagesData = null;
        renderStages();
        current = null;
    }
    function showEmpty() {
        closeDoc();
        $('doc-title').textContent = '';
        $('page-input').value = '';
        $('page-total').textContent = '—';
        $('empty').hidden = false;
        renderSidebar();
        loadNotes(true);
    }

    // ---------- 閱讀位置：記住頁碼，並讓細翻跟著目前頁 ----------
    function reportPosition() {
        clearTimeout(reportTimer);
        reportTimer = setTimeout(() => {
            if (!current?.pages.length) return;
            const page = currentPage();
            $('page-input').value = page + 1;
            settledPage = page;
            notesPageChanged(page);
            renderStages();
            [page - 1, page, page + 1].forEach((p) => { const holder = holderOf(p); if (holder) ensureOcrLayer(holder); });
            if (holdPosition === current.name) {  // 引用跳轉：不改記住的位置，只讓細翻跟著目前頁
                api(`${docApi(current.name)}/focus`, { page }).catch(() => {});
                return;
            }
            if (lastReported === `${current.name}:${page}`) return;
            lastReported = `${current.name}:${page}`;
            app.state.positions = { ...app.state.positions, [current.name]: page };
            api('/api/state', { last: current.name, page }).catch(() => {});
            api(`${docApi(current.name)}/focus`, { page }).catch(() => {});
        }, 300);
    }
    viewer.addEventListener('scroll', reportPosition, { passive: true });
    $('page-input').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') scrollToPage(Number($('page-input').value) - 1);
    });

    const clampZoom = (z) => Math.max(0.5, Math.min(3, Math.round(z * 100) / 100));
    function setZoom(next) {
        if (pinch) commitPinch();
        zoom = clampZoom(next);
        api('/api/state', { zoom }).catch(() => {});
        if (current) fitPages();
    }
    $('zoom-in').addEventListener('click', () => setZoom(Math.floor(zoom * 10 + 1.001) / 10));
    $('zoom-out').addEventListener('click', () => setZoom(Math.ceil(zoom * 10 - 1.001) / 10));
    $('zoom-label').addEventListener('click', () => setZoom(1));
    let resizeTimer = null;
    window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => { if (current) fitPages(); }, 200);
    });

    // ---------- 細翻狀態 ----------
    function setStatus(text) { $('status').textContent = text; }
    // 工具列狀態格：只顯示目前頁的階段。紅 未解析 → 黃 OCR完成（掃描頁已辨識文字）→ 綠 細掃完成（所在分段已解析）
    // → 灰 整本解析完成（整本通過完成檢查，之後不再背景處理）
    let stagesData = null;
    function renderStages(stages) {
        if (stages !== undefined) stagesData = stages;
        const box = $('stages');
        const st = stagesData;
        box.hidden = !st || !current;
        if (box.hidden) return;
        const page = settledPage ?? currentPage();  // 0 起算
        const start = page - page % st.chunk_pages;
        const scanned = st.textless.includes(page);
        const summary = `整本：已解析 ${st.parse[0]}/${st.parse[1]} 段、已細翻 ${st.fine[0]}/${st.fine[1]} 段`
            + (st.textless.length ? `、掃描頁 OCR ${st.ocr.length}/${st.textless.length} 頁` : '');
        let level, label, tip;
        if (st.complete) {
            [level, label, tip] = ['whole', '整本解析完成', '整本已解析、OCR 完並通過檢查，之後不再背景解析與 OCR'];
        } else if (st.whole || st.chunks.includes(start)) {
            [level, label, tip] = ['parsed', '細掃完成', '本頁已用 MinerU 解析'];
        } else if (scanned && st.ocr.includes(page)) {
            [level, label, tip] = ['ocr', 'OCR完成', '本頁是掃描頁，已辨識文字，還沒解析'];
        } else {
            [level, label, tip] = ['none', '未解析', st.skipped.includes(start) ? '本頁解析逾時，目前用粗翻（Shift+\\ 可重試）'
                : scanned ? '本頁是掃描頁，還沒辨識文字，也還沒解析' : '本頁還沒解析'];
        }
        if (!st.complete && st.issues?.length) tip += `\n尚未通過整本檢查：${st.issues.join('；')}`;
        box.dataset.level = level;
        box.textContent = label;
        box.title = `${tip}\n${summary}`;
    }
    let statusText = '';
    const handlers = {
        progress(msg) {
            renderStages(msg.stages);
            if (!statusText) setStatus(msg.pending || !['auto', 'ahead'].includes(currentMode()) ? '' : '已全部細翻');
        },
        status(msg) { statusText = msg.text; setStatus(msg.text); },
        fine(msg) {
            // 粗翻顯示中的段落換成細翻；區塊可能被歸到相鄰頁
            [msg.page - 1, msg.page, msg.page + 1].forEach((page) => {
                holderOf(page)?.querySelectorAll('.overlay:not(.fine):not([data-forced])').forEach((el) => fillOverlay(el, page));
            });
        },
    };
    function connectEvents() {
        const owner = current;
        if (!owner?.pages.length || owner.events) return;
        owner.events = new EventSource(`${docApi(owner.name)}/events`);
        owner.events.onmessage = (e) => {
            const msg = JSON.parse(e.data);
            if (current === owner) handlers[msg.type]?.(msg);
        };
        owner.events.onopen = () => {
            lastReported = null;
            reportPosition();
        };
    }

    // ---------- Ctrl：切換滑鼠所在段落的譯文 ----------
    const mouse = { x: 0, y: 0 };
    document.addEventListener('mousemove', (e) => {
        mouse.x = e.clientX;
        mouse.y = e.clientY;
        updateFigureButton(e.target);
    }, { passive: true });

    async function pageData(page) {
        const owner = current;
        if (!owner.blocks[page]) {
            // 失敗不記住，下次再試；否則這一頁之後按 Ctrl 都沒有反應
            owner.blocks[page] = api(`${docApi(owner.name)}/pages/${page}`)
                .catch((e) => { delete owner.blocks[page]; throw e; });
        }
        return owner.blocks[page];
    }
    async function pageBlocks(page) { return (await pageData(page)).blocks; }
    function holderAtMouse() {
        return [...pagesBox.querySelectorAll('.pdf-page')].find((el) => {
            const r = el.getBoundingClientRect();
            return mouse.x >= r.left && mouse.x <= r.right && mouse.y >= r.top && mouse.y <= r.bottom;
        });
    }
    async function blockAtPoint(x, y) {
        const holder = holderAtMouse();
        if (!holder) return null;
        const r = holder.getBoundingClientRect();
        const px = (x - r.left) / r.width * 100, py = (y - r.top) / r.height * 100;
        const blocks = await pageBlocks(Number(holder.dataset.page));
        const block = blocks.find((b) => px >= b.left - 0.5 && px <= b.left + b.width + 0.5
                                      && py >= b.top - 0.5 && py <= b.top + b.height + 0.5);
        return block ? { block, holder } : null;
    }

    // 譯文字級：放得進框的最大值，讓譯文填滿框（中文通常比英文短）。不用區塊的行數估字級：
    // 舊掃描 PDF 的 PyMuPDF 會把一行拆成好幾段，摘要 6 行報成 21 行，估出來的字太小。
    // 上限是頁高的千分比，跟著縮放；上下限在「設置」的譯文字級調整（overlay_font_max／overlay_font_min）
    function fitOverlay(el) {
        const pageHeight = el.closest('.pdf-page').clientHeight;
        const { overlay_font_max: maxPermille = 35, overlay_font_min: minPx = 10 } = app.settings || {};
        // 量的時候先關掉捲軸：overflow-y:auto 在試到太大的字級時會長出捲軸，之後試較小的字級，
        // 捲軸不一定馬上消失，內文被擠窄、多出一行，結果選到放不下的字級（Linsay 第 1 頁 0_6）
        el.style.overflowY = 'hidden';
        const fits = (size) => { el.style.fontSize = `${size}px`; return el.scrollHeight <= el.clientHeight; };
        const min = minPx * Math.min(1, zoom);  // 縮小頁面時下限跟著降，譯文才縮得進框裡、不出捲軸
        let lo = min, hi = Math.max(min, Math.min(el.clientHeight, pageHeight * maxPermille / 1000));
        let size = hi;
        if (!fits(hi)) {
            if (fits(lo)) {
                // 二分搜尋（精度為字級的 2%）；每量一次都要重算版面，所以不逐步縮小
                const step = Math.max(lo * 0.02, 0.25);
                while (hi - lo > step) {
                    const mid = (lo + hi) / 2;
                    if (fits(mid)) lo = mid; else hi = mid;
                }
            }
            size = lo;  // 最小字級也放不下時維持最小字級，讓框可以捲動
            el.style.fontSize = `${size}px`;
        }
        el.style.overflowY = '';
        // 恢復 auto 後若因小數點誤差又放不下，再縮 3%，避免剛好多出捲軸
        if (size > min && el.scrollHeight > el.clientHeight) el.style.fontSize = `${Math.max(min, size * 0.97)}px`;
    }
    async function fillOverlay(el, page, source = 'auto') {
        try {
            const res = await api(`${docApi(current.name)}/translate`, { page, block: el.dataset.block, source });
            if (source === 'auto') delete el.dataset.forced;
            else el.dataset.forced = source;  // 手動選的不會被細翻完成事件換掉
            el.innerHTML = res.html;
            el.classList.remove('waiting');
            el.classList.toggle('fine', res.source === 'fine');
            fitOverlay(el);
            if (res.source === 'fine' && window.MathJax?.typesetPromise) {
                await MathJax.typesetPromise([el]).catch(() => {});
                fitOverlay(el);
            }
            return true;
        } catch (e) {
            if (el.classList.contains('waiting')) el.remove();
            notify(e.message);
            return false;
        }
    }
    async function toggleParagraph() {
        if (!current?.pages.length) return;
        // 掃描頁第一次要 OCR，可能等好幾秒，先讓使用者知道有在處理
        const slow = setTimeout(() => notify('正在辨識這一頁的文字（掃描頁需要 OCR，約幾秒）…'), 600);
        let hit;
        try {
            hit = await blockAtPoint(mouse.x, mouse.y);
        } catch (e) {
            notify(`無法取得這一頁的文字：${e.message}`);
            return;
        } finally {
            clearTimeout(slow);
        }
        if (!hit) {
            const page = holderAtMouse()?.dataset.page;
            if (page !== undefined && !(await pageBlocks(Number(page))).length) notify('這一頁找不到可翻譯的段落，細翻完成後才看得到譯文');
            return;
        }
        const { block, holder } = hit;
        const existing = holder.querySelector(`.overlay[data-block="${block.id}"]`);
        if (existing) { existing.remove(); return; }
        const el = document.createElement('div');
        el.className = 'overlay waiting';
        Object.assign(el.dataset, { block: block.id, height: block.height, lines: block.lines });
        Object.assign(el.style, { left: `${block.left}%`, top: `${block.top}%`,
                                  width: `${block.width}%`, height: `${block.height}%` });
        el.textContent = '翻譯中…';
        holder.querySelector('.overlay-layer').append(el);
        fitOverlay(el);
        fillOverlay(el, Number(holder.dataset.page));
    }
    // Shift+Ctrl：滑鼠所在的譯文在粗翻與細翻之間切換
    async function switchSource() {
        if (!current?.pages.length) return;
        const hit = await blockAtPoint(mouse.x, mouse.y).catch(() => null);
        const el = hit && hit.holder.querySelector(`.overlay[data-block="${hit.block.id}"]`);
        if (!el) { notify('先按 Ctrl 顯示譯文，再按 Shift+Ctrl 切換粗翻與細翻'); return; }
        const target = el.classList.contains('fine') ? 'rough' : 'fine';
        if (await fillOverlay(el, Number(hit.holder.dataset.page), target)) notify(target === 'fine' ? '細翻' : '粗翻');
    }

    // ---------- 游標移到圖上時顯示「擷取圖片」 ----------
    const figureBox = document.createElement('div');
    figureBox.className = 'figure-box';
    figureBox.innerHTML = '<button class="tool primary" type="button">擷取圖片</button>';
    const figureButton = figureBox.firstChild;
    let hoverFigure = null;

    function hideFigure() {
        hoverFigure = null;
        figureBox.remove();
    }
    async function updateFigureButton(target) {
        const holder = target.closest?.('.pdf-page');
        if (!holder || !current?.pages.length) { hideFigure(); return; }
        const page = Number(holder.dataset.page);
        const owner = current;
        const { figures } = await pageData(page).catch(() => ({ figures: [] }));
        if (current !== owner) return;
        const r = holder.getBoundingClientRect();
        const x = (mouse.x - r.left) / r.width * 100, y = (mouse.y - r.top) / r.height * 100;
        const index = figures.findIndex((f) => x >= f.left && x <= f.left + f.width && y >= f.top && y <= f.top + f.height);
        if (index < 0) { hideFigure(); return; }
        if (hoverFigure?.page === page && hoverFigure.index === index) return;
        hoverFigure = { page, index };
        const f = figures[index];
        Object.assign(figureBox.style, { left: `${f.left}%`, top: `${f.top}%`, width: `${f.width}%`, height: `${f.height}%` });
        holder.querySelector('.overlay-layer').append(figureBox);
    }
    figureButton.addEventListener('mousedown', (e) => e.stopPropagation());
    figureButton.addEventListener('click', async () => {
        const { page, index } = hoverFigure;
        const url = `${docApi(current.name)}/pages/${page}/figures/${index}.png`;
        try {
            // 直接傳 Promise，瀏覽器才會把等待下載的時間算在這次點擊內
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': fetch(url).then((r) => r.blob()) })]);
            notify('已複製圖片，可以貼到 AI');
        } catch (e) {
            window.open(url, '_blank');
            notify('無法直接複製，已在新分頁開啟圖片');
        }
    });

    // 只有單獨按下再放開 Ctrl 才切換；Ctrl+C、Ctrl+滾輪、Ctrl+點擊都不算。
    // 只按 Shift+Ctrl（沒有其他鍵）則切換粗翻與細翻
    let ctrlAlone = false, shiftCtrl = false;
    const typing = () => ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName);
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Control' || e.key === 'Shift') {
            if (e.repeat) return;
            if (e.ctrlKey && e.shiftKey) { shiftCtrl = true; ctrlAlone = false; }
            else if (e.key === 'Control') ctrlAlone = true;
        } else {
            ctrlAlone = false;
            shiftCtrl = false;
        }
    });
    // Shift+\：重新解析滑鼠所在頁（不在頁面上時用目前頁）的那一段，給沒有細翻到的頁重來一次
    document.addEventListener('keydown', async (e) => {
        if (e.code !== 'Backslash' || !e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.repeat || typing() || !current?.pages.length) return;
        e.preventDefault();
        const under = document.elementFromPoint(mouse.x, mouse.y)?.closest('.pdf-page');
        const page = under ? Number(under.dataset.page) : currentPage();
        try {
            const r = await api(`${docApi(current.name)}/reparse`, { page });
            const what = r.mode === 'parse' ? '重新解析' : '重新解析，之後細翻';
            notify(`第 ${r.start + 1}–${r.end + 1} 頁已排入${what}；原文沒變的段落沿用原本的譯文`);
        } catch (err) { notify(`無法重新解析：${err.message}`); }
    });
    document.addEventListener('keyup', (e) => {
        if ((e.key === 'Control' || e.key === 'Shift') && shiftCtrl) {
            shiftCtrl = false;
            ctrlAlone = false;
            if (!typing()) switchSource();
        } else if (e.key === 'Control' && ctrlAlone) {
            ctrlAlone = false;
            if (!typing()) toggleParagraph();
        }
    });
    document.addEventListener('mousedown', () => { ctrlAlone = false; shiftCtrl = false; });
    window.addEventListener('blur', () => { ctrlAlone = false; shiftCtrl = false; });
    // 觸控板雙指縮放（瀏覽器送成 ctrlKey 的 wheel）與 Ctrl+滾輪：手勢進行中只用 CSS transform 放大整疊頁面，
    // 以手勢起點為中心、跟著 deltaY 連續變化，像看圖片一樣順；停下 200 毫秒才真的重排、重畫成清晰的頁面
    viewer.addEventListener('wheel', (e) => {
        if (!e.ctrlKey) return;
        e.preventDefault();
        ctrlAlone = false;
        if (!current) return;
        if (!pinch) {
            const box = pagesBox.getBoundingClientRect();
            pinch = { from: zoom, x: e.clientX, y: e.clientY };
            pagesBox.style.transformOrigin = `${e.clientX - box.left}px ${e.clientY - box.top}px`;
        }
        // 觸控板每次只送幾個單位，滑鼠滾輪一格約 100；限制單次幅度，預設靈敏度下滑鼠一格約放大 14%
        // 靈敏度與等待時間在「設置」的縮放區塊調整（library.db，預設值見 config.ADVANCED_DEFAULTS）
        const { zoom_sensitivity: speed = 22, zoom_settle_ms: settle = 200 } = app.settings || {};
        const delta = Math.max(-60, Math.min(60, e.deltaMode === 1 ? e.deltaY * 20 : e.deltaY));
        zoom = clampZoom(zoom * Math.exp(-delta * speed / 10000));
        pagesBox.style.transform = `scale(${zoom / pinch.from})`;
        $('zoom-label').textContent = `${Math.round(zoom * 100)}%`;
        clearTimeout(pinchTimer);
        pinchTimer = setTimeout(commitPinch, settle);
    }, { passive: false });
    // 手勢結束：記下手勢起點下方是哪一頁的哪個位置，拿掉 transform 重排後把同一點捲回原處
    function commitPinch() {
        clearTimeout(pinchTimer);
        const p = pinch;
        pinch = null;
        if (!p) return;
        const holder = document.elementFromPoint(p.x, p.y)?.closest('.pdf-page') || holderOf(currentPage());
        const before = holder?.getBoundingClientRect();
        pagesBox.style.transform = '';
        api('/api/state', { zoom }).catch(() => {});
        if (!current) return;
        fitPages();
        if (!before) return;
        const fx = (p.x - before.left) / before.width, fy = (p.y - before.top) / before.height;
        const after = holder.getBoundingClientRect();
        viewer.scrollTop += after.top + fy * after.height - p.y;
        viewer.scrollLeft += after.left + fx * after.width - p.x;
    }

    // ---------- 選字：查詢與問 Claude ----------
    const menu = $('selection-menu');
    let picked = { text: '', context: '', pages: [] };

    function selectedPages(sel) {
        const pageOf = (node) => Number((node.nodeType === Node.TEXT_NODE ? node.parentElement : node)
            ?.closest('.pdf-page')?.dataset.page);
        const ends = [pageOf(sel.anchorNode), pageOf(sel.focusNode)].filter((p) => !Number.isNaN(p));
        if (!ends.length) return [];
        const pages = [];
        for (let p = Math.min(...ends); p <= Math.max(...ends); p++) pages.push(p);
        return pages;
    }
    function cleanTerm(text) {
        return text.replace(/\s+/g, ' ').replace(/^[\s.,;:!?()[\]{}"'「」（），。]+|[\s.,;:!?()[\]{}"'「」（），。]+$/g, '');
    }
    document.addEventListener('mouseup', (e) => {
        if (menu.contains(e.target) || $('annot-menu').contains(e.target) || drawing) return;
        setTimeout(async () => {
            const sel = window.getSelection();
            const text = sel ? cleanTerm(sel.toString()) : '';
            if (!text || !sel.rangeCount || !viewer.contains(sel.anchorNode)) {
                menu.hidden = true;
                showAnnotationMenu(e);  // 沒有選字時，點在標記上就開標記選單
                return;
            }
            $('annot-menu').hidden = true;
            const rect = sel.getRangeAt(0).getBoundingClientRect();
            const hit = await blockAtPoint(mouse.x, mouse.y).catch(() => null);
            picked = { text, context: hit?.block.text?.slice(0, 1000) || '', pages: selectedPages(sel) };
            menu.style.left = `${Math.min(rect.left, window.innerWidth - 150)}px`;
            menu.style.top = `${Math.max(rect.top - 38, 8)}px`;
            menu.hidden = false;
        }, 0);
    });
    menu.addEventListener('mousedown', (e) => e.preventDefault());

    // ---------- 標記與註解：只存在書庫，不寫回 PDF ----------
    // rects 單位是 point，相對 PyMuPDF 的 page.rect（與引用跳轉相同）；畫面上換成頁面比例
    const ANNOT_LABELS = { yellow: '黃', green: '綠', blue: '藍', red: '紅' };
    let activeAnnotation = null;

    async function pageView(owner, page) {
        if (!owner.views[page]) {
            const view = (await owner.pdf.getPage(page + 1)).getViewport({ scale: 1 });
            owner.views[page] = { width: view.width, height: view.height };
        }
        return owner.views[page];
    }
    async function loadAnnotations(owner = current) {
        try {
            owner.annotations = (await api(`${docApi(owner.name)}/annotations`)).annotations;
        } catch (e) { notify(`無法讀取註解：${e.message}`); return; }
        if (current === owner) { await renderAnnotations(owner); renderSidebar(); }
    }
    async function renderAnnotations(owner) {
        pagesBox.querySelectorAll('.annot-mark, .annot-badge').forEach((el) => el.remove());
        for (const a of owner.annotations) {
            const holder = holderOf(a.page);
            if (!holder || current !== owner) continue;
            const view = await pageView(owner, a.page);
            a.rects.forEach(([x0, y0, x1, y1]) => {
                const mark = document.createElement('div');
                mark.className = a.kind === 'box' ? 'annot-mark box' : 'annot-mark';
                mark.dataset.id = a.id;
                mark.dataset.color = a.color;
                Object.assign(mark.style, { left: `${x0 / view.width * 100}%`, top: `${y0 / view.height * 100}%`,
                                            width: `${(x1 - x0) / view.width * 100}%`, height: `${(y1 - y0) / view.height * 100}%` });
                holder.querySelector('.annot-layer').append(mark);
            });
            if (a.note) {
                const [, y0, x1, y1] = a.rects[0];
                const badge = document.createElement('button');
                badge.className = 'annot-badge';
                badge.type = 'button';
                badge.textContent = '註';
                badge.title = a.note;  // 滑鼠移上去顯示註解；用屬性設定，不經過 HTML
                Object.assign(badge.style, { left: `${x1 / view.width * 100}%`, top: `${(y0 + y1) / 2 / view.height * 100}%` });
                badge.addEventListener('mousedown', (e) => e.stopPropagation());
                badge.addEventListener('click', () => editNote(a));
                holder.querySelector('.overlay-layer').append(badge);
            }
        }
    }
    // 選取範圍換成每頁的標記框：與反白色塊同一套逐行合併（selectionLines），單位換成 point
    async function selectionRects(sel, pages) {
        const range = sel.getRangeAt(0);
        const byPage = new Map();
        for (const page of pages) {
            const holder = holderOf(page);
            if (!holder) continue;
            const box = holder.getBoundingClientRect();  // 先量，後面的 await 期間頁面可能捲動
            const lines = selectionLines(range, holder);
            if (!lines.length) continue;
            const view = await pageView(current, page);
            const sx = view.width / box.width, sy = view.height / box.height;
            byPage.set(page, lines.map((l) => [(l.l - box.left) * sx, (l.t - box.top) * sy,
                                               (l.r - box.left) * sx, (l.b - box.top) * sy].map((v) => Math.round(v * 10) / 10)));
        }
        return byPage;
    }
    function askNote(quote, initial = '') {
        $('note-quote').textContent = quote;
        $('note-text').value = initial;
        $('note-modal').hidden = false;
        $('note-text').focus();
        return new Promise((resolve) => {
            $('note-save').onclick = () => { $('note-modal').hidden = true; resolve($('note-text').value.trim()); };
            $('note-cancel').onclick = () => { $('note-modal').hidden = true; resolve(null); };
        });
    }
    async function createAnnotations(color, withNote) {
        const sel = window.getSelection();
        if (!current || !sel?.rangeCount) return;
        const text = sel.toString().replace(/\s+/g, ' ').trim().slice(0, 5000);
        const groups = await selectionRects(sel, picked.pages);  // 開註解視窗前先算，焦點移走後選取會消失
        menu.hidden = true;
        if (!groups.size) { notify('這段文字無法標記'); return; }
        let note = '';
        if (withNote) {
            note = await askNote(text);
            if (note === null) return;
        }
        sel.removeAllRanges();
        try {
            for (const [page, rects] of groups) {
                await api(`${docApi(current.name)}/annotations`, { page, rects, text, color, note });
            }
        } catch (e) { notify(e.message); }
        loadAnnotations();
    }
    $('menu-colors').addEventListener('click', (e) => {
        const { color } = e.target.dataset;
        if (color) createAnnotations(color, false);
    });
    $('menu-note').addEventListener('click', () => createAnnotations('yellow', true));

    // 框選註解：不靠文字層，直接在頁面上拖曳畫方框（掃描頁、圖、公式都能標）
    let drawing = false;
    let draft = null;
    function setDrawing(on) {
        drawing = on;
        viewer.classList.toggle('drawing', on);
        $('draw-box').classList.toggle('active', on);
        if (!on) { draft?.el.remove(); draft = null; }
    }
    $('draw-box').addEventListener('click', () => setDrawing(!drawing));
    // 方框內的文字：取文字層（含 OCR 層）中心落在框內的片段，沒有就留空
    function textInBox(holder, box) {
        return [...holder.querySelectorAll('.textLayer span')].filter((s) => {
            const r = s.getBoundingClientRect();
            const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
            return r.width && cx >= box.left && cx <= box.right && cy >= box.top && cy <= box.bottom;
        }).map((s) => s.textContent).join(' ').replace(/\s+/g, ' ').trim().slice(0, 5000);
    }
    viewer.addEventListener('mousedown', (e) => {
        const holder = drawing && e.button === 0 && !e.target.closest('.overlay, .tool, .annot-badge') && e.target.closest('.pdf-page');
        if (!holder) return;
        e.preventDefault();  // 不要開始選字
        const el = document.createElement('div');
        el.className = 'annot-draft';
        holder.append(el);
        draft = { holder, el, x: e.clientX, y: e.clientY };
    });
    function draftBox(e) {
        const page = draft.holder.getBoundingClientRect();
        const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
        const x = clamp(e.clientX, page.left, page.right), y = clamp(e.clientY, page.top, page.bottom);
        return { left: Math.min(x, draft.x), top: Math.min(y, draft.y), right: Math.max(x, draft.x), bottom: Math.max(y, draft.y), page };
    }
    document.addEventListener('mousemove', (e) => {
        if (!draft) return;
        const b = draftBox(e);
        Object.assign(draft.el.style, { left: `${b.left - b.page.left}px`, top: `${b.top - b.page.top}px`,
                                        width: `${b.right - b.left}px`, height: `${b.bottom - b.top}px` });
    });
    document.addEventListener('mouseup', async (e) => {
        if (!draft) return;
        const { holder, el } = draft;
        const b = draftBox(e);
        draft = null;
        if (b.right - b.left < 6 || b.bottom - b.top < 6) { el.remove(); showAnnotationMenu(e); return; }  // 只是點一下：點在標記上就開選單
        const owner = current, page = Number(holder.dataset.page);
        const view = await pageView(owner, page);
        const sx = view.width / b.page.width, sy = view.height / b.page.height;
        const rect = [(b.left - b.page.left) * sx, (b.top - b.page.top) * sy, (b.right - b.page.left) * sx, (b.bottom - b.page.top) * sy]
            .map((v) => Math.round(v * 10) / 10);
        const text = textInBox(holder, b);
        const note = await askNote(text || `第 ${page + 1} 頁的框選範圍`);
        el.remove();
        if (note === null) return;
        try {
            await api(`${docApi(owner.name)}/annotations`, { page, rects: [rect], text, color: 'yellow', note, kind: 'box' });
        } catch (err) { notify(err.message); }
        loadAnnotations(owner);
    });

    function annotationAt(x, y) {
        const hit = [...pagesBox.querySelectorAll('.annot-mark')].find((m) => {
            const r = m.getBoundingClientRect();
            return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
        });
        return hit && current?.annotations.find((a) => String(a.id) === hit.dataset.id);
    }
    function showAnnotationMenu(e) {
        const a = e.target.closest?.('#viewer') && !e.target.closest('.overlay, .tool, .annot-badge') && annotationAt(e.clientX, e.clientY);
        if (!a) { $('annot-menu').hidden = true; return; }
        activeAnnotation = a;
        Object.assign($('annot-menu').style, { left: `${Math.min(e.clientX, window.innerWidth - 220)}px`, top: `${Math.max(e.clientY - 44, 8)}px` });
        $('annot-menu').hidden = false;
    }
    async function updateAnnotation(a, changes) {
        try { await fetch(`/api/annotations/${a.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(changes) }).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); }); }
        catch (e) { notify(`無法更新標記：${e.message}`); }
        loadAnnotations();
    }
    async function editNote(a) {
        $('annot-menu').hidden = true;
        const note = await askNote(a.text, a.note || '');
        if (note !== null) updateAnnotation(a, { note });
    }
    $('annot-menu').addEventListener('mousedown', (e) => e.preventDefault());
    $('annot-colors').addEventListener('click', (e) => {
        const { color } = e.target.dataset;
        if (color && activeAnnotation) { $('annot-menu').hidden = true; updateAnnotation(activeAnnotation, { color }); }
    });
    $('annot-edit').addEventListener('click', () => { if (activeAnnotation) editNote(activeAnnotation); });
    $('annot-delete').addEventListener('click', async () => {
        $('annot-menu').hidden = true;
        if (!activeAnnotation) return;
        try {
            const res = await fetch(`/api/annotations/${activeAnnotation.id}`, { method: 'DELETE' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
        } catch (e) { notify(`無法刪除標記：${e.message}`); }
        loadAnnotations();
    });

    function annotationRows() {
        if (!current) return '<p class="doc-note">先開啟一份文件。</p>';
        if (!current.annotations.length) return '<p class="doc-note">這份文件還沒有標記。選取文字後，在浮動選單選顏色或按「註解」；沒有文字的地方可以按工具列的「框選」畫方框。</p>';
        return current.annotations.map((a) => `<button class="annot-row" data-annot="${a.id}">
                <span class="doc-note"><span class="annot-dot annot-mark-dot" data-color="${escapeHtml(a.color)}"></span>第 ${a.page + 1} 頁・${escapeHtml(ANNOT_LABELS[a.color] || '')}</span>
                <span class="annot-text">${escapeHtml(a.text || (a.kind === 'box' ? '（框選範圍）' : '（沒有文字）'))}</span>
                ${a.note ? `<span class="annot-note">${escapeHtml(a.note)}</span>` : ''}
            </button>`).join('');
    }
    $('doc-list').addEventListener('click', (e) => {
        const row = e.target.closest('[data-annot]');
        if (!row) return;
        const a = current?.annotations.find((x) => String(x.id) === row.dataset.annot);
        if (!a) return;
        const holder = holderOf(a.page);
        if (!holder) return;
        viewer.scrollTop = holder.offsetTop + holder.clientHeight * (a.rects[0][1] / (current.views[a.page]?.height || 1)) - viewer.clientHeight / 3;
        pagesBox.querySelectorAll(`.annot-mark[data-id="${a.id}"]`).forEach((m) => {
            m.classList.add('flash');
            setTimeout(() => m.classList.remove('flash'), 1500);
        });
    });

    // ---------- 書籤與目錄 ----------
    // 自己加的書籤存在書庫（page 0 起算、y 是頁高比例）；目錄是 PDF 內建的大綱，用 PDF.js 讀，不存
    let renamingBookmark = null;
    const outlineOpen = new Set();
    async function loadBookmarks(owner = current) {
        try { owner.bookmarks = (await api(`${docApi(owner.name)}/bookmarks`)).bookmarks; }
        catch (e) { notify(`無法讀取書籤：${e.message}`); return; }
        if (current === owner) renderSidebar();
    }
    // 目錄是一列 { title, depth, page, y }；parent 與 children 由深度推回，編輯時只動這四個欄位
    function linkOutline(items) {
        const stack = [];
        items.forEach((item, i) => {
            item.depth = Math.min(item.depth, stack.length);  // 不能比上一項深超過一層
            stack.length = item.depth;
            item.parent = item.depth ? stack[item.depth - 1] : -1;
            item.children = false;
            if (item.parent >= 0) items[item.parent].children = true;
            stack.push(i);
        });
        return items;
    }
    // 有自訂目錄就用它，否則讀 PDF 內建大綱；頁碼先解析好，才能顯示，也才知道在不在開啟範圍內
    async function loadOutline(owner) {
        owner.outline = 'loading';
        const custom = await api(`${docApi(owner.name)}/outline`).then((r) => r.items).catch(() => null);
        if (custom) {
            owner.outline = linkOutline(custom);
            owner.outlineCustom = true;
            if (current === owner && sideView === 'bookmarks') renderSidebar();
            return;
        }
        const items = [];
        const walk = async (nodes, depth, parent) => {
            for (const node of nodes || []) {
                const item = { title: node.title || '（無標題）', depth, page: null, y: 0 };
                items.push(item);
                try {
                    const spot = node.dest ? await destSpot(owner, node.dest) : null;
                    if (spot) Object.assign(item, spot);
                } catch (e) { /* 壞掉的目的地：照樣列出，但不能跳 */ }
                if (node.items?.length) await walk(node.items, depth + 1, items.length - 1);
            }
        };
        try { await walk(await owner.pdf.getOutline(), 0, -1); } catch (e) { /* 沒有大綱 */ }
        owner.outline = linkOutline(items);
        owner.outlineCustom = false;
        if (current === owner && sideView === 'bookmarks') renderSidebar();
    }

    // 編輯目錄：每次變動都整份存回書庫（只存 title、depth、page、y），第一次存就成了這份文件的自訂目錄
    let outlineEditing = false;
    let resetArmed = false;
    let focusOutline = null;  // 重繪後要聚焦的項目（新增時）
    let outlineSaving = Promise.resolve();
    function saveOutline() {
        const owner = current;
        linkOutline(owner.outline);
        const items = owner.outline.map(({ title, depth, page, y }) => ({ title, depth, page, y }));
        outlineSaving = outlineSaving.then(() => putOutline(owner, items));  // 依序送出，後一次一定蓋過前一次
    }
    async function putOutline(owner, items) {
        try {
            const res = await fetch(`${docApi(owner.name)}/outline`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items }) });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            owner.outlineCustom = true;
        } catch (e) { notify(`無法儲存目錄：${e.message}`); }
    }
    function editOutline(i, action) {
        const items = current.outline, item = items[i];
        if (action === 'left') item.depth = Math.max(item.depth - 1, 0);
        if (action === 'right') item.depth += 1;  // linkOutline 會限制在上一項深度 + 1
        if (action === 'up' && i > 0) [items[i - 1], items[i]] = [items[i], items[i - 1]];
        if (action === 'down' && i < items.length - 1) [items[i + 1], items[i]] = [items[i], items[i + 1]];
        if (action === 'delete') items.splice(i, 1);
        saveOutline();
        renderSidebar();
    }
    function insertOutline() {
        const page = currentPage(), box = holderOf(page)?.getBoundingClientRect();
        if (!box) return;
        const y = Math.round(Math.min(Math.max((viewer.getBoundingClientRect().top + 12 - box.top) / box.height, 0), 1) * 1000) / 1000;
        const items = current.outline;
        let at = items.length;  // 插在第一個位置比它後面的項目之前
        const later = items.findIndex((o) => o.page !== null && (o.page > page || (o.page === page && o.y > y)));
        if (later >= 0) at = later;
        items.splice(at, 0, { title: `第 ${page + 1} 頁`, depth: at > 0 ? items[at - 1].depth : 0, page, y });
        focusOutline = at;
        saveOutline();
        renderSidebar();
    }
    function outlineHead() {
        if (!Array.isArray(current.outline)) return '<div class="side-section"><strong>目錄</strong></div>';
        if (!outlineEditing) {
            return `<div class="side-section"><strong>目錄${current.outlineCustom ? '<span class="doc-note">（已編輯）</span>' : ''}</strong>
                <button class="tool" data-outline-mode="edit">編輯</button></div>`;
        }
        return `<div class="side-section"><strong>編輯目錄</strong><span class="outline-tools">
            <button class="tool" data-outline-mode="insert" title="在目前捲到的位置插入一節">＋ 目前位置</button>
            ${current.outlineCustom ? `<button class="tool" data-outline-mode="reset">${resetArmed ? '確定還原？' : '還原'}</button>` : ''}
            <button class="tool primary" data-outline-mode="done">完成</button></span></div>`;
    }
    function outlineRows() {
        if (!Array.isArray(current.outline)) {
            if (current.pdf && current.outline === null) loadOutline(current);
            return '<p class="doc-note">讀取中…</p>';
        }
        if (!current.outline.length) {
            return outlineEditing ? '<p class="doc-note">捲到章節開頭，按「＋ 目前位置」加入。</p>'
                : '<p class="doc-note">這份 PDF 沒有內建目錄（掃描書通常沒有）。按「編輯」可以自己建立。</p>';
        }
        if (outlineEditing) {
            return current.outline.map((item, i) => `<div class="doc-row outline-edit" style="padding-left:${item.depth * 12}px">
                <input class="outline-input" data-outline-input="${i}" value="${escapeHtml(item.title)}" maxlength="300">
                <button class="doc-action" data-outline-jump="${i}" title="跳到這一節">${item.page !== null ? item.page + 1 : '—'}</button>
                <button class="doc-action" data-outline-edit="left" data-i="${i}" title="升一層">←</button>
                <button class="doc-action" data-outline-edit="right" data-i="${i}" title="降一層">→</button>
                <button class="doc-action" data-outline-edit="up" data-i="${i}" title="上移">↑</button>
                <button class="doc-action" data-outline-edit="down" data-i="${i}" title="下移">↓</button>
                <button class="doc-action" data-outline-edit="delete" data-i="${i}" title="刪除這一項（子項目保留）">×</button>
            </div>`).join('');
        }
        const visible = (item) => item.parent < 0 || (outlineOpen.has(item.parent) && visible(current.outline[item.parent]));
        return current.outline.map((item, i) => {
            if (!visible(item)) return '';
            const usable = item.page !== null && current.pages.includes(item.page);
            const toggle = item.children
                ? `<button class="outline-toggle" data-outline-toggle="${i}">${outlineOpen.has(i) ? '▾' : '▸'}</button>`
                : '<span class="outline-toggle"></span>';
            return `<div class="doc-row" style="padding-left:${item.depth * 12}px">${toggle}
                <button class="doc-item" data-outline="${i}" ${usable ? '' : 'disabled'} title="${escapeHtml(item.title)}">
                    ${item.page !== null ? `<span class="doc-note">${item.page + 1}</span>` : ''}<span class="doc-name">${escapeHtml(item.title)}</span></button>
            </div>`;
        }).join('');
    }
    function bookmarkRows() {
        if (!current) return '<p class="doc-note">先開啟一份文件。</p>';
        const marks = current.bookmarks.map((b) => renamingBookmark === b.id
            ? `<div class="doc-row"><input class="bookmark-input" data-bookmark-input="${b.id}" value="${escapeHtml(b.title)}" maxlength="200"></div>`
            : `<div class="doc-row">
                <button class="doc-item" data-bookmark="${b.id}" title="${escapeHtml(b.title)}">
                    <span class="doc-note">${b.page + 1}</span><span class="doc-name">${escapeHtml(b.title)}</span></button>
                <button class="doc-action" data-rename-bookmark="${b.id}" title="重新命名">改名</button>
                <button class="doc-action" data-delete-bookmark="${b.id}" title="刪除書籤">×</button>
            </div>`).join('') || '<p class="doc-note">還沒有書籤。捲到想記住的位置，按「＋ 加入目前位置」。</p>';
        return `<div class="side-section"><strong>我的書籤</strong><button class="tool" data-add-bookmark="1">＋ 加入目前位置</button></div>
            ${marks}
            ${outlineHead()}
            ${outlineRows()}`;
    }
    function scrollToSpot(page, y) {
        const holder = holderOf(page);
        if (!holder) { notify('這一頁不在目前開啟的範圍內'); return; }
        viewer.scrollTop = holder.offsetTop + holder.clientHeight * y - 12;
    }
    async function addBookmark() {
        if (!current?.pages.length) return;
        const page = currentPage(), box = holderOf(page).getBoundingClientRect();
        const top = viewer.getBoundingClientRect().top + 12;
        const y = Math.round(Math.min(Math.max((top - box.top) / box.height, 0), 1) * 1000) / 1000;
        // 預設名稱用這個位置所在的目錄章節；沒有目錄就由伺服器給「第 N 頁」
        const outline = Array.isArray(current.outline) ? current.outline : [];
        const section = outline.filter((o) => o.page !== null && (o.page < page || (o.page === page && o.y <= y))).pop();
        try {
            const b = await api(`${docApi(current.name)}/bookmarks`, { page, y, title: section?.title || '' });
            current.bookmarks.push(b);
            current.bookmarks.sort((a, c) => a.page - c.page || a.y - c.y || a.id - c.id);
            renamingBookmark = b.id;  // 加完直接可以改名，Enter 保留
        } catch (e) { notify(e.message); }
        renderSidebar();
    }
    async function finishRename(input, save) {
        if (renamingBookmark === null) return;
        const id = Number(input.dataset.bookmarkInput), title = input.value.trim();
        renamingBookmark = null;
        const b = current?.bookmarks.find((x) => x.id === id);
        if (save && title && b && title !== b.title) {
            try {
                const res = await fetch(`/api/bookmarks/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }) });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                b.title = title;
            } catch (e) { notify(`無法重新命名：${e.message}`); }
        }
        renderSidebar();
    }
    $('doc-list').addEventListener('keydown', (e) => {
        if (!e.target.matches('.bookmark-input')) return;
        if (e.key === 'Enter') finishRename(e.target, true);
        if (e.key === 'Escape') { e.stopPropagation(); finishRename(e.target, false); }
    });
    $('doc-list').addEventListener('focusout', (e) => {
        if (e.target.matches('.bookmark-input')) finishRename(e.target, true);
    });
    $('doc-list').addEventListener('click', async (e) => {
        const target = e.target.closest('button');
        if (!target || !current || sideView !== 'bookmarks') return;
        const { addBookmark: add, bookmark, renameBookmark, deleteBookmark, outline, outlineToggle } = target.dataset;
        if (add) addBookmark();
        if (bookmark) {
            const b = current.bookmarks.find((x) => String(x.id) === bookmark);
            if (b) scrollToSpot(b.page, b.y);
        }
        if (renameBookmark) { renamingBookmark = Number(renameBookmark); renderSidebar(); }
        if (deleteBookmark) {
            try {
                const res = await fetch(`/api/bookmarks/${deleteBookmark}`, { method: 'DELETE' });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                current.bookmarks = current.bookmarks.filter((b) => String(b.id) !== deleteBookmark);
            } catch (err) { notify(`無法刪除書籤：${err.message}`); }
            renderSidebar();
        }
        if (outline) {
            const item = current.outline[Number(outline)];
            scrollToSpot(item.page, item.y);
        }
        if (outlineToggle) {
            const i = Number(outlineToggle);
            outlineOpen.has(i) ? outlineOpen.delete(i) : outlineOpen.add(i);
            renderSidebar();
        }
        const { outlineMode, outlineEdit, outlineJump } = target.dataset;
        if (outlineEdit) editOutline(Number(target.dataset.i), outlineEdit);
        if (outlineJump) {
            const item = current.outline[Number(outlineJump)];
            if (item.page !== null) scrollToSpot(item.page, item.y);
        }
        if (outlineMode === 'edit' || outlineMode === 'done') {
            outlineEditing = outlineMode === 'edit';
            resetArmed = false;
            renderSidebar();
        }
        if (outlineMode === 'insert') insertOutline();
        if (outlineMode === 'reset') {
            if (!resetArmed) {  // 按兩次才還原，避免誤觸丟掉整份編輯
                resetArmed = true;
                renderSidebar();
                setTimeout(() => { if (resetArmed) { resetArmed = false; renderSidebar(); } }, 3000);
                return;
            }
            resetArmed = false;
            try {
                const res = await fetch(`${docApi(current.name)}/outline`, { method: 'DELETE' });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
            } catch (err) { notify(`無法還原目錄：${err.message}`); return; }
            current.outline = null;
            outlineOpen.clear();
            renderSidebar();
        }
    });
    // 改名在離開輸入框時存；Enter 等同離開
    $('doc-list').addEventListener('change', (e) => {
        if (!e.target.matches('.outline-input') || !current) return;
        const item = current.outline[Number(e.target.dataset.outlineInput)];
        const title = e.target.value.trim();
        if (item && title && title !== item.title) { item.title = title; saveOutline(); }
    });
    $('doc-list').addEventListener('keydown', (e) => {
        if (e.target.matches('.outline-input') && e.key === 'Enter') e.target.blur();
    });
    $('open-bookmarks').addEventListener('click', () => {
        sideView = sideView === 'bookmarks' ? 'files' : 'bookmarks';
        if (document.body.classList.contains('side-closed')) {
            document.body.classList.remove('side-closed');
            fitPages();
        }
        renderSidebar();
    });

    let lookupId = 0;
    $('menu-lookup').addEventListener('click', async () => {
        menu.hidden = true;
        const id = ++lookupId;
        const { text, context } = picked;
        $('lookup').hidden = false;
        $('lookup-term').textContent = text;
        $('lookup-zh').textContent = '查詢中…';
        const useLocal = ['auto', 'ctrl', 'ahead'].includes(currentMode());  // 只解析或關閉細翻時不用本機模型，只顯示 Google 譯名
        $('lookup-more').textContent = useLocal ? '本機模型正在依上下文補充…' : '';
        $('lookup-sentences').innerHTML = '';
        api('/api/lookup', { term: text })
            .then((r) => { if (id === lookupId) $('lookup-zh').textContent = r.translation; })
            .catch((e) => { if (id === lookupId) $('lookup-zh').textContent = e.message; });
        if (!useLocal) return;
        try {
            const more = await api('/api/explain', { term: text, context });
            if (id !== lookupId) return;
            $('lookup-more').textContent = [more.translation && `此處：${more.translation}`, more.explanation]
                .filter(Boolean).join('　');
            $('lookup-sentences').innerHTML = (more.sentences || []).map((s) =>
                `<li>${escapeHtml(s.en)}<br>${escapeHtml(s.zh)}</li>`).join('');
        } catch (e) {
            if (id === lookupId) $('lookup-more').textContent = e.message;
        }
    });
    $('lookup-close').addEventListener('click', () => { lookupId++; $('lookup').hidden = true; });

    // 預設擷取整段；按「只擷取選取的部分」由伺服器把解析結果裁到選取範圍。
    // 公式在解析完才有 LaTeX，先給 PDF 文字，解析好再換掉
    let askTimer = null;
    let askWhole = false;
    async function loadExtract(owner) {
        clearTimeout(askTimer);
        $('ask-whole').textContent = askWhole ? '只擷取選取的部分' : '擷取整段';
        try {
            const res = await api(`${docApi(owner)}/extract`,
                { pages: picked.pages, text: picked.text, context: picked.context, whole: askWhole });
            if ($('ask-modal').hidden) return;
            if (res.markdown) {
                $('ask-text').value = res.markdown;
                $('ask-preview').innerHTML = res.html;
                window.MathJax?.typesetPromise?.([$('ask-preview')]);
                $('ask-note').textContent = askWhole || res.trimmed
                    ? '公式已是 LaTeX，貼到 AI 就能讀。可以直接修改下面的內容。'
                    : '對不準選取的範圍，先給整段；公式已是 LaTeX。';
                return;
            }
            $('ask-text').value = askWhole ? (picked.context || picked.text) : picked.text;
            $('ask-note').textContent = res.waiting ? '這幾頁正在解析，完成後公式會自動換成 LaTeX；目前是 PDF 文字。'
                : '這段找不到解析結果，目前是 PDF 文字，公式可能失真。';
            if (res.waiting) askTimer = setTimeout(() => loadExtract(owner), 3000);
        } catch (e) {
            $('ask-note').textContent = e.message;
        }
    }
    $('ask-whole').addEventListener('click', () => {
        if (!current) return;
        askWhole = !askWhole;
        $('ask-preview').innerHTML = '';
        loadExtract(current.name);
    });
    $('menu-ask').addEventListener('click', () => {
        menu.hidden = true;
        askWhole = true;  // 預設整段（使用者偏好）；按「只擷取選取的部分」才裁到選取範圍
        $('ask-text').value = picked.context || picked.text;
        $('ask-preview').innerHTML = '';
        $('ask-answer').innerHTML = '';
        $('ask-input').value = '';
        $('ask-note').textContent = '';
        $('ask-direct').hidden = !app.claude_api;
        $('ask-modal').hidden = false;
        loadExtract(current.name);
    });
    $('ask-close').addEventListener('click', () => {
        clearTimeout(askTimer);
        $('ask-modal').hidden = true;
    });
    $('ask-copy').addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText($('ask-text').value);
            notify('已複製');
        } catch (e) {
            $('ask-text').select();
            notify('無法自動複製，請按 Ctrl+C');
        }
    });
    $('ask-api').addEventListener('click', async () => {
        $('ask-answer').textContent = 'Claude 思考中…';
        try {
            const res = await api(`${docApi(current.name)}/ask`, { text: $('ask-text').value, question: $('ask-input').value });
            $('ask-answer').innerHTML = res.html;
            window.MathJax?.typesetPromise?.([$('ask-answer')]);
        } catch (e) {
            $('ask-answer').textContent = e.message;
        }
    });

    // ---------- 引用跳轉：/?doc=<文件名稱>&page=<1 起算>&bbox=x0,y0,x1,y1 ----------
    // bbox 單位是 point，相對 PyMuPDF 的 page.rect，原點在左上角；換成頁面比例畫在 overlay 上。
    // 跳轉後的位置不寫回記住的閱讀位置，直到使用者自己捲動、點擊或按鍵。
    let holdPosition = null;  // 暫停記錄位置的文件名稱
    ['wheel', 'mousedown', 'touchstart'].forEach((type) =>
        viewer.addEventListener(type, () => { holdPosition = null; }, { passive: true }));
    document.addEventListener('keydown', (e) => {
        if (!['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) holdPosition = null;
        if (e.key === 'Escape') { citationBox.remove(); $('annot-menu').hidden = true; setDrawing(false); }
    });

    const citationBox = document.createElement('div');
    citationBox.className = 'citation-box';
    citationBox.innerHTML = '<button class="tool" type="button" title="清除標示（Esc）">×</button>';
    citationBox.firstChild.addEventListener('mousedown', (e) => e.stopPropagation());
    citationBox.firstChild.addEventListener('click', () => citationBox.remove());

    function readJump() {
        const params = new URLSearchParams(location.search);
        if (!params.has('doc') && !params.has('pdf')) return null;
        history.replaceState(null, '', location.pathname);  // 重新整理時不再跳一次
        return { name: params.get('doc'), pdf: params.get('pdf'), page: params.get('page'), bbox: params.get('bbox') };
    }
    // ?pdf=<完整路徑>：已在書庫就直接跳；在開啟過的資料夾內但還沒加入時，先問使用者
    async function jumpToPdf(jump) {
        let check;
        try {
            check = await api(`/api/check-pdf?path=${encodeURIComponent(jump.pdf)}`);
        } catch (e) { notify(`無法檢查檔案：${e.message}`); return; }
        if (!check.allowed) { notify('不能加入這個檔案（必須是已開啟資料夾內的 PDF）'); return; }
        if (check.in_library) { await jumpTo({ ...jump, name: check.name }); return; }
        const parts = jump.pdf.split(/[\\/]/);
        $('add-file').textContent = parts[parts.length - 1];
        $('add-path').textContent = jump.pdf;
        $('add-modal').hidden = false;
        const confirmed = await new Promise((resolve) => {
            $('add-confirm').onclick = () => resolve(true);
            $('add-cancel').onclick = () => resolve(false);
        });
        $('add-modal').hidden = true;
        if (!confirmed) return;
        try {
            const { name } = await api('/api/docs', { path: jump.pdf });
            await refresh();
            await jumpTo({ ...jump, name });
        } catch (e) { notify(e.message); }
    }
    function parseBbox(text) {
        if (!text) return null;
        const values = text.split(',').map(Number);
        const valid = values.length === 4 && values.every(Number.isFinite) && values[2] > values[0] && values[3] > values[1];
        return valid ? values : undefined;
    }
    // smooth：同一份文件、距離不超過 GLIDE_PAGES 頁時平移過去，看得出目標和目前位置的關係；
    // 再遠就直接跳，否則平移經過的每一頁都會被 lazy 觀察器排進渲染（上千頁的書會卡住）
    const GLIDE_PAGES = 5;
    async function jumpTo({ name, page, bbox }, { smooth = false } = {}) {
        const doc = app.docs.find((d) => d.name === name);
        if (!doc?.has_pdf) { notify(doc ? '找不到這份文件的 PDF' : '找不到文件'); return; }
        const index = Number(page) - 1;
        holdPosition = name;
        const sameDoc = current?.name === name;
        if (!sameDoc) {
            keepOpen(name);
            await openDoc(name, index);
        }
        if (current?.name !== name || !current.pages.length) return;
        if (!Number.isInteger(index) || !current.pages.includes(index)) { notify('頁碼超出範圍'); return; }
        const glide = smooth && sameDoc && Math.abs(index - currentPage()) <= GLIDE_PAGES;
        const box = parseBbox(bbox);
        if (box === undefined) { notify('框的座標格式錯誤，只捲到該頁'); scrollToPage(index); return; }
        if (box) { await markCitation(index, box, glide); return; }
        const holder = holderOf(index);
        viewer.scrollTo({ top: holder.offsetTop - 12, behavior: glide ? 'smooth' : 'auto' });
    }
    async function markCitation(index, [x0, y0, x1, y1], glide = false) {
        const view = (await current.pdf.getPage(index + 1)).getViewport({ scale: 1 });
        if (x0 < -1 || y0 < -1 || x1 > view.width + 1 || y1 > view.height + 1) { notify('框超出頁面範圍，只捲到該頁'); scrollToPage(index); return; }
        Object.assign(citationBox.style, {
            left: `${x0 / view.width * 100}%`, top: `${y0 / view.height * 100}%`,
            width: `${(x1 - x0) / view.width * 100}%`, height: `${(y1 - y0) / view.height * 100}%`,
        });
        const holder = holderOf(index);
        holder.querySelector('.overlay-layer').append(citationBox);
        citationBox.classList.remove('flash');
        void citationBox.offsetWidth;  // 重新觸發動畫：連點同一個引用也會再閃一次
        citationBox.classList.add('flash');
        // 框放在視窗上方 1/3 處，這也是判斷目前頁的位置
        const top = holder.offsetTop + holder.clientHeight * (y0 / view.height) - viewer.clientHeight / 3;
        viewer.scrollTo({ top, behavior: glide ? 'smooth' : 'auto' });
    }

    // ---------- 解說面板：顯示 notes/ 裡 Claude Code 寫的解說檔（只讀，格式見 docs/explanations.md） ----------
    // 列表每 3 秒重抓一次（伺服器只重讀改過的檔案），Claude 寫好新檔幾秒內就出現；點引用在閱讀器裡跳到原位並畫框。
    const notes = { open: false, docName: null, list: [], root: '', sig: '', detail: null, page: null };
    function storedNotesOpen() { try { return localStorage.getItem('paperai-notes-open') === '1'; } catch { return false; } }
    function setNotesOpen(open) {
        if (!open) setNotesMax(false);
        notes.open = open;
        $('notes-panel').hidden = !open;
        $('open-notes').classList.toggle('active', open);
        try { localStorage.setItem('paperai-notes-open', open ? '1' : '0'); } catch { /* 無痕視窗等情況不記也沒關係 */ }
        fitPages();
        if (open) loadNotes(true);
    }
    const pageRange = (pages) => !pages.length ? '' : pages.length === 1 ? `第 ${pages[0]} 頁`
        : pages.every((p, i) => i === 0 || p === pages[i - 1] + 1) ? `第 ${pages[0]}–${pages[pages.length - 1]} 頁` : `第 ${pages.join('、')} 頁`;
    // 面板關著也要抓：PDF 上的解說標記不依賴面板
    async function loadNotes(force = false) {
        const name = current?.name || null;
        // 換文件時先保留正在看的解說：點了引用到另一份文件的引用，解說也列在那份文件下，留在原內容才不會跳回列表
        if (name !== notes.docName) { notes.docName = name; notes.list = []; notes.sig = ''; force = true; }
        if (!name) { notes.detail = null; renderNotes(); return; }
        if (!current.pages.length) return;  // 文件還在載入；openDoc 載完會再呼叫
        let data;
        try { data = await api(`${docApi(name)}/notes`); } catch (e) { if (force) notify(`無法讀取解說：${e.message}`); return; }
        if (current?.name !== name) return;
        const sig = JSON.stringify(data.notes.map((n) => [n.id || n.file, n.mtime]));
        if (!force && sig === notes.sig) return;
        notes.sig = sig;
        notes.list = data.notes;
        notes.root = data.root;
        renderNoteMarks();
        if (notes.detail) {
            const fresh = data.notes.find((n) => n.id === notes.detail.id);
            if (!fresh) { if (!force) notify('這份解說已被刪除或改了 id'); notes.detail = null; }
            else if (fresh.mtime !== notes.detail.mtime) { await openNote(fresh.id, true); return; }
            else return;  // 內容沒變，留在原本的解說
        }
        renderNotes();
    }
    setInterval(() => { if (current && document.visibilityState === 'visible') loadNotes(); }, 3000);
    function notesPageChanged(page) {
        if (notes.page === page) return;
        notes.page = page;
        if (notes.open && !notes.detail) renderNotes();
    }
    function renderNotes() {
        $('notes-back').hidden = !notes.detail;
        if (notes.detail) return;  // 內容頁由 openNote 畫
        $('notes-heading').textContent = '解說';
        const body = $('notes-body');
        if (!current) { body.innerHTML = '<p class="doc-note">先開啟一份文件。</p>'; return; }
        // 用最後回報的目前頁：解說放大時 PDF 隱藏，currentPage() 量不到位置
        const here = (notes.page ?? (current.pages.length ? currentPage() : 0)) + 1;
        const rows = (list) => list.map((n) => n.error
            ? `<div class="note-item note-error"><strong>${escapeHtml(n.file)}</strong><span class="note-meta">格式錯誤：${escapeHtml(n.error)}</span></div>`
            : `<button class="note-item${n.pages.includes(here) ? ' here' : ''}" data-note="${escapeHtml(n.id)}">
                ${n.pages.includes(here) ? '<span class="note-here">本頁</span>' : ''}<strong>${escapeHtml(n.title)}</strong>
                ${n.question ? `<span class="note-meta">${escapeHtml(n.question)}</span><br>` : ''}
                <span class="note-meta">${escapeHtml(pageRange(n.pages))}${n.updated ? `・${escapeHtml(n.updated)}` : ''}</span></button>`).join('');
        const ok = notes.list.filter((n) => !n.error).sort((a, b) => (a.pages[0] ?? 0) - (b.pages[0] ?? 0));
        const onPage = ok.filter((n) => n.pages.includes(here)), others = ok.filter((n) => !n.pages.includes(here));
        const broken = notes.list.filter((n) => n.error);
        if (!notes.list.length) {
            body.innerHTML = `<p class="doc-note">這份文件還沒有解說。在 Claude Code 問問題並請它存成解說，幾秒內就會出現在這裡。</p>
                <p class="doc-note">解說資料夾：${escapeHtml(notes.root)}</p>`;
            return;
        }
        body.innerHTML = (onPage.length ? `<div class="notes-section">第 ${here} 頁</div>${rows(onPage)}` : '')
            + (others.length ? `<div class="notes-section">${onPage.length ? '其他頁' : '全部'}</div>${rows(others)}` : '')
            + (broken.length ? `<div class="notes-section">無法讀取</div>${rows(broken)}` : '');
    }
    // PDF → 解說：被解說引用的段落右側畫一個小標記；同一個位置被好幾份解說引用時合成一個
    async function renderNoteMarks() {
        const owner = current;
        if (!owner?.pdf) return;
        pagesBox.querySelectorAll('.note-mark').forEach((m) => m.remove());
        const spots = new Map();
        notes.list.filter((n) => !n.error).forEach((n) => (n.marks || []).forEach((m) => {
            const key = `${m.page}:${m.bbox.join(',')}`;
            if (!spots.has(key)) spots.set(key, { page: m.page - 1, bbox: m.bbox, items: [] });
            spots.get(key).items.push({ id: n.id, title: n.title, n: m.n });
        }));
        for (const spot of spots.values()) {
            const holder = holderOf(spot.page);
            if (!holder) continue;  // 頁碼範圍文件不含這一頁
            const view = await pageView(owner, spot.page);
            if (current !== owner) return;
            const [x0, y0, x1] = spot.bbox;
            const mark = document.createElement('button');
            mark.type = 'button';
            mark.className = 'note-mark';
            mark.textContent = spot.items.length > 1 ? `解 ${spot.items.length}` : '解';
            mark.title = spot.items.map((it) => `解說：${it.title}`).join('\n');  // 標題只放 title（純文字）
            // 放在段落右邊；段落太靠右時放進段落右上角
            const right = Math.min(x1 / view.width * 100 + 0.6, 96.5);
            Object.assign(mark.style, { left: `${Math.max(right, x0 / view.width * 100)}%`, top: `${y0 / view.height * 100}%` });
            mark.noteItems = spot.items;
            holder.querySelector('.note-marks').append(mark);
        }
    }
    // 標記上的按下與放開不往下傳，否則文件層的 mouseup 會當成點在頁面上（關選單、開標記選單）
    ['mousedown', 'mouseup'].forEach((type) => pagesBox.addEventListener(type, (e) => {
        if (e.target.closest('.note-mark')) e.stopPropagation();
    }));
    pagesBox.addEventListener('click', async (e) => {
        const mark = e.target.closest('.note-mark');
        if (!mark) return;
        const items = mark.noteItems;
        if (!notes.open) setNotesOpen(true);
        if (items.length > 1) {  // 好幾份解說引用同一段：回到列表，它們都在「本頁」
            notes.detail = null;
            renderNotes();
            return;
        }
        await openNote(items[0].id, false, items[0].n);
    });
    async function openNote(id, keepScroll = false, focusCite = null) {
        let note;
        try { note = await api(`/api/notes/${encodeURIComponent(id)}`); } catch (e) { notify(e.message); return; }
        const top = $('notes-body').scrollTop;
        notes.detail = note;
        $('notes-back').hidden = false;
        $('notes-heading').textContent = note.title;
        const pages = pageRange(note.pages);
        $('notes-body').innerHTML = `<p class="note-meta">${note.question ? `問題：${escapeHtml(note.question)}<br>` : ''}${escapeHtml(pages)}${note.updated ? `・${escapeHtml(note.updated)}` : ''}</p>
            <div class="note-content">${note.html}</div>`;
        // 引文只用 title 屬性顯示（純文字），不放進 HTML
        $('notes-body').querySelectorAll('.note-cite').forEach((b) => {
            const c = note.citations[b.dataset.cite];
            b.title = `第 ${c.page} 頁${c.verified === 'exact' ? '' : '（位置未核對）'}\n${c.quote}`;
        });
        $('notes-body').scrollTop = keepScroll ? top : 0;
        const typeset = window.MathJax?.typesetPromise?.([$('notes-body')]).catch(() => {});
        if (focusCite !== null) {
            // 從 PDF 標記打開：捲到講這一段的引用並閃一下。等公式排好再捲，位置才不會被撐開的公式推走
            await typeset;
            const target = $('notes-body').querySelector(`.note-cite[data-cite="${Number(focusCite)}"]`);
            if (target) {
                target.scrollIntoView({ block: 'center', behavior: 'smooth' });
                target.classList.remove('flash');
                void target.offsetWidth;
                target.classList.add('active', 'flash');
            }
        }
    }
    $('open-notes').addEventListener('click', () => setNotesOpen(!notes.open));
    // 放大：解說佔滿閱讀區（PDF 隱藏）；還原時重排 PDF
    function setNotesMax(max) {
        if (document.body.classList.contains('notes-max') === max) return;
        document.body.classList.toggle('notes-max', max);
        $('notes-max').textContent = max ? '⤡' : '⤢';
        $('notes-max').title = max ? '還原（顯示 PDF）' : '放大解說（佔滿閱讀區）';
        if (!max) fitPages();
    }
    $('notes-max').addEventListener('click', () => setNotesMax(!document.body.classList.contains('notes-max')));
    // 拖曳左邊框調寬度：拖曳中只改面板寬度，放開才重排 PDF（重排會重畫頁面）；寬度記在瀏覽器，雙擊恢復預設
    const NOTES_MIN = 260;
    function applyNotesWidth(width) {
        if (!width) { $('notes-panel').style.width = ''; return; }
        const max = Math.max(NOTES_MIN, window.innerWidth - ($('sidebar').offsetWidth || 0) - 240);  // PDF 至少留 240px
        $('notes-panel').style.width = `${Math.min(Math.max(width, NOTES_MIN), max)}px`;
    }
    try { applyNotesWidth(Number(localStorage.getItem('paperai-notes-width')) || 0); } catch { /* 沒有就用預設寬度 */ }
    $('notes-resizer').addEventListener('pointerdown', (e) => {
        e.preventDefault();
        const handle = $('notes-resizer');
        handle.setPointerCapture(e.pointerId);
        handle.classList.add('dragging');
        document.body.classList.add('notes-resizing');
        const move = (ev) => applyNotesWidth(window.innerWidth - ev.clientX);
        const up = () => {
            handle.removeEventListener('pointermove', move);
            handle.removeEventListener('pointerup', up);
            handle.removeEventListener('pointercancel', up);
            handle.classList.remove('dragging');
            document.body.classList.remove('notes-resizing');
            try { localStorage.setItem('paperai-notes-width', String(parseInt($('notes-panel').style.width, 10) || '')); } catch { /* 不記也沒關係 */ }
            fitPages();
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', up);
        handle.addEventListener('pointercancel', up);
    });
    $('notes-resizer').addEventListener('dblclick', () => {
        applyNotesWidth(0);
        try { localStorage.removeItem('paperai-notes-width'); } catch { /* 不記也沒關係 */ }
        fitPages();
    });
    $('notes-close').addEventListener('click', () => setNotesOpen(false));
    $('notes-back').addEventListener('click', () => { notes.detail = null; renderNotes(); $('notes-body').scrollTop = 0; });
    $('notes-body').addEventListener('click', (e) => {
        const item = e.target.closest('[data-note]');
        if (item) { openNote(item.dataset.note); return; }
        const cite = e.target.closest('.note-cite');
        if (cite && notes.detail) {
            setNotesMax(false);  // 放大時 PDF 是隱藏的，先還原才看得到跳過去的位置
            const c = notes.detail.citations[cite.dataset.cite];
            $('notes-body').querySelectorAll('.note-cite.active').forEach((b) => b.classList.remove('active'));
            cite.classList.add('active');
            citationBox.remove();
            const spot = { page: c.page, bbox: c.bbox ? c.bbox.join(',') : null };
            // 引用可能在另一份文件：書庫裡有就切過去開（jumpTo 只在同一份文件時平移），沒有就走 ?pdf= 的確認加入
            const name = c.target.doc || (!c.target.pdf ? current?.name : null);
            if (name) jumpTo({ ...spot, name }, { smooth: true });
            else jumpToPdf({ ...spot, pdf: c.target.pdf });
            return;
        }
        const link = e.target.closest('a[href]');
        if (!link) return;
        e.preventDefault();
        let url;
        try { url = new URL(link.getAttribute('href'), location.href); } catch { return; }
        const params = url.searchParams;
        const local = ['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/';
        if (local && params.has('doc')) {
            jumpTo({ name: params.get('doc'), page: params.get('page'), bbox: params.get('bbox') }, { smooth: true });
        } else if (local && params.has('pdf')) {
            jumpToPdf({ pdf: params.get('pdf'), page: params.get('page'), bbox: params.get('bbox') });
        } else if (['http:', 'https:'].includes(url.protocol)) {
            window.open(url.href, '_blank', 'noopener');
        }
    });
    if (storedNotesOpen()) setNotesOpen(true);

    // ---------- 程式更新後自動重新載入 ----------
    // 伺服器的 version 是啟動時間加上前端檔案的修改時間：改了前端，或伺服器換成新版本（paperai/autoreload.py），都會變。
    // 變了就等使用者停手（沒有選取、沒有開著的對話框、沒有在輸入，3 秒沒有操作）再重新載入，回到同一份文件的同一個位置。
    let codeVersion = null, reloadPending = false, lastInputAt = Date.now(), mouseHeld = false;
    ['keydown', 'wheel', 'mousemove', 'touchstart'].forEach((type) =>
        document.addEventListener(type, () => { lastInputAt = Date.now(); }, { passive: true, capture: true }));
    document.addEventListener('mousedown', () => { mouseHeld = true; lastInputAt = Date.now(); }, true);
    document.addEventListener('mouseup', () => { mouseHeld = false; lastInputAt = Date.now(); }, true);
    function userBusy() {
        const sel = getSelection();
        const active = document.activeElement;
        return mouseHeld || Date.now() - lastInputAt < 3000 || (sel && !sel.isCollapsed)
            || !!document.querySelector('.modal-backdrop:not([hidden])') || !$('settings-panel').hidden
            || !!active?.matches('input, textarea, select, [contenteditable="true"]');
    }
    async function checkVersion() {
        if (!reloadPending) {
            let version;
            try { version = (await fetch('/api/version').then((r) => r.json())).version; } catch { return; }  // 伺服器正在換版本
            if (codeVersion === null) codeVersion = version;
            reloadPending = version !== codeVersion;
        }
        if (!reloadPending || document.visibilityState !== 'visible' || userBusy()) return;
        sessionStorage.setItem('paperai-reload', JSON.stringify({ name: current?.name || null, scroll: viewer.scrollTop }));
        location.reload();
    }
    setInterval(checkVersion, 2000);
    checkVersion();
    function takeReload() {
        const raw = sessionStorage.getItem('paperai-reload');
        sessionStorage.removeItem('paperai-reload');
        try { return raw ? JSON.parse(raw) : null; } catch { return null; }
    }

    // ---------- 啟動：網址指定位置時跳過去，否則回到上次的檔案 ----------
    (async () => {
        const reloaded = takeReload();
        await refresh();
        await loadFolders();
        zoom = app.state.zoom || 1;
        $('zoom-label').textContent = `${Math.round(zoom * 100)}%`;
        const jump = readJump();
        if (jump) { await (jump.name ? jumpTo(jump) : jumpToPdf(jump)); return; }  // 兩者都有時以 doc 為準
        if (reloaded) {  // 程式更新後自動重新載入：回到這個分頁原本的文件與捲動位置（多分頁時各自不同）
            if (reloaded.name && app.docs.some((d) => d.name === reloaded.name && d.has_pdf)) {
                await openDoc(reloaded.name);
                if (current?.name === reloaded.name) { viewer.scrollTop = reloaded.scroll; reportPosition(); }
            }
            return;
        }
        if (app.docs.some((d) => d.name === app.state.last && d.has_pdf)) {
            if (!app.state.files.includes(app.state.last)) keepOpen(app.state.last);  // 上次從資料夾開的文件也要出現在清單
            openDoc(app.state.last);
        }
    })();
})();
