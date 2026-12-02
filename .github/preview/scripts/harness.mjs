/**
 * Records the README preview of a VS Code extension: packages the extension, installs it into an
 * isolated VS Code, lets a record script drive that VS Code over the Chrome DevTools Protocol and
 * encodes the screencast into a looping GIF with ffmpeg.
 *
 * Shared by the record scripts of several extensions: keep every copy identical.
 *
 * Environment:
 *   VSCODE_EXECUTABLE    VS Code to record (default: the user installation)
 *   FFMPEG               ffmpeg executable (default: ffmpeg on PATH)
 *   PREVIEW_DEMO_ROOT    where demo workspaces are built (default: C:\Demo, elsewhere <tmp>/readme-preview-demo)
 *   PREVIEW_REUSE_VSIX=1 install the VSIX packaged by the previous run instead of packaging again
 *   PREVIEW_KEEP=1       keep the frames, the isolated profile and VS Code's output after the run
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright-core';

const MARKER = '.readme-preview';
const VIEWPORT = { width: 1100, height: 700 };
const FRAME_MS = 70;
const FINAL_HOLD_MS = 2200;

const BASE_SETTINGS = {
    'workbench.colorTheme': 'Default Dark Modern',
    'workbench.startupEditor': 'none',
    'workbench.tips.enabled': false,
    'workbench.enableExperiments': false,
    'workbench.welcomePage.walkthroughs.openOnInstall': false,
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'workbench.editor.empty.hint': 'hidden',
    'workbench.layoutControl.enabled': false,
    'workbench.hover.delay': 500,
    'chat.disableAIFeatures': true,
    'chat.commandCenter.enabled': false,
    'window.restoreWindows': 'none',
    'window.newWindowDimensions': 'maximized',
    'window.titleBarStyle': 'custom',
    'window.menuStyle': 'custom',
    'window.confirmBeforeClose': 'never',
    'editor.minimap.enabled': false,
    'editor.fontSize': 14,
    'editor.cursorBlinking': 'solid',
    'editor.accessibilitySupport': 'off',
    'editor.stickyScroll.enabled': false,
    'editor.hover.enabled': 'off',
    'editor.lightbulb.enabled': 'off',
    'editor.occurrencesHighlight': 'off',
    'editor.selectionHighlight': false,
    'explorer.autoReveal': false,
    'explorer.confirmDragAndDrop': false,
    'files.hotExit': 'off',
    'git.openRepositoryInParentFolders': 'never',
    // Enabled, so that Git does not ask whether to enable it after the first fetch
    'git.autofetch': true,
    'git.autofetchPeriod': 3600,
    'git.confirmSync': false,
    'extensions.autoUpdate': false,
    'extensions.autoCheckUpdates': false,
    'extensions.ignoreRecommendations': true,
    'update.mode': 'none',
    'update.titleBar': false,
    'update.showReleaseNotes': false,
    'telemetry.telemetryLevel': 'off',
    'security.workspace.trust.enabled': false,
    'terminal.integrated.enablePersistentSessions': false
};

const GIT_CONFIG = '[user]\n\tname = Demo\n\temail = demo@example.com\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n';

function log(message) {
    console.log(`[preview] ${message}`);
}

async function waitFor(label, probe, timeout = 60000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const value = await probe();
        if (value) {
            return value;
        }
        await delay(100);
    }
    throw new Error(`Timed out waiting for ${label}.`);
}

/** The environment without the variables a parent VS Code sets, which would turn Code.exe into Node or a CLI. */
function cleanEnvironment(extra = {}) {
    const environment = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (!key.startsWith('VSCODE_') && !key.startsWith('ELECTRON_')) {
            environment[key] = value;
        }
    }
    return { ...environment, ...extra };
}

function run(command, args, options = {}) {
    const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024, ...options });
    if (result.error) {
        throw result.error;
    }
    if (result.status !== 0) {
        throw new Error(`${path.basename(command)} ${args.join(' ')} failed with ${String(result.status)}:\n${result.stdout ?? ''}${result.stderr ?? ''}`);
    }
    return result.stdout;
}

/** Clears and recreates a directory, refusing to clear one that this recorder did not create. */
export function ownedDirectory(directory) {
    if (existsSync(directory)) {
        const entries = readdirSync(directory);
        if (entries.length > 0 && !entries.includes(MARKER)) {
            throw new Error(`Refusing to clear ${directory}: it was not created by the preview recorder.`);
        }
        rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    }
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, MARKER), 'Created by a README preview record script; cleared on its next run.\n');
    return directory;
}

/** Writes `{ 'relative/path': 'content' }` below `root`. */
export function writeFiles(root, files) {
    for (const [relative, content] of Object.entries(files)) {
        const file = path.join(root, relative);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, content);
    }
}

function findVSCode() {
    const configured = process.env.VSCODE_EXECUTABLE;
    const candidates = configured ? [configured] : process.platform === 'win32'
        ? [path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe'), path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Microsoft VS Code', 'Code.exe')]
        : process.platform === 'darwin'
            ? ['/Applications/Visual Studio Code.app/Contents/MacOS/Electron']
            : ['/usr/share/code/code', '/usr/lib/code/code'];
    const executable = candidates.find(candidate => existsSync(candidate));
    if (!executable) {
        throw new Error('VS Code was not found. Set VSCODE_EXECUTABLE to its executable.');
    }
    return executable;
}

/** The `cli.js` that `bin/code(.cmd)` runs with ELECTRON_RUN_AS_NODE, in the flat and the versioned layout. */
function cliScript(executable) {
    const directory = path.dirname(executable);
    const launcher = path.join(directory, 'bin', 'code.cmd');
    if (existsSync(launcher)) {
        const match = /%~dp0\.\.\\([^"]*cli\.js)/.exec(readFileSync(launcher, 'utf8'));
        if (match) {
            return path.join(directory, match[1]);
        }
    }
    const candidates = [path.join(directory, 'resources', 'app', 'out', 'cli.js'), path.join(directory, '..', 'Resources', 'app', 'out', 'cli.js')];
    for (const entry of readdirSync(directory)) {
        candidates.push(path.join(directory, entry, 'resources', 'app', 'out', 'cli.js'));
    }
    const script = candidates.find(candidate => existsSync(candidate));
    if (!script) {
        throw new Error(`Cannot find the VS Code CLI next to ${executable}.`);
    }
    return script;
}

function findFfmpeg() {
    if (process.env.FFMPEG) {
        return process.env.FFMPEG;
    }
    if (!spawnSync('ffmpeg', ['-version'], { windowsHide: true }).error) {
        return 'ffmpeg';
    }
    const winget = path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe');
    if (existsSync(winget)) {
        return winget;
    }
    throw new Error('ffmpeg was not found. Install it (winget install Gyan.FFmpeg) or set FFMPEG.');
}

/** Draws a pointer, click ripples and key caps above the workbench; runs inside the page. */
function installOverlay(start) {
    const doc = globalThis.document;
    doc.getElementById('readme-preview-overlay')?.remove();
    const svg = 'http://www.w3.org/2000/svg';
    const layer = doc.createElement('div');
    layer.id = 'readme-preview-overlay';
    Object.assign(layer.style, { position: 'fixed', inset: '0', pointerEvents: 'none', zIndex: '2147483647', overflow: 'hidden' });
    const pointer = doc.createElementNS(svg, 'svg');
    pointer.setAttribute('width', '20');
    pointer.setAttribute('height', '28');
    pointer.setAttribute('viewBox', '0 0 20 28');
    Object.assign(pointer.style, { position: 'absolute', left: '0', top: '0', overflow: 'visible', filter: 'drop-shadow(0 1px 2px rgba(0, 0, 0, 0.7))' });
    const arrow = doc.createElementNS(svg, 'path');
    arrow.setAttribute('d', 'M1.5 1.5 L1.5 21.5 L6.6 16.8 L10.2 25 L13.8 23.5 L10.3 15.4 L17.2 15.4 Z');
    arrow.setAttribute('fill', '#ffffff');
    arrow.setAttribute('stroke', '#111111');
    arrow.setAttribute('stroke-width', '1.4');
    arrow.setAttribute('stroke-linejoin', 'round');
    pointer.appendChild(arrow);
    const keys = doc.createElement('div');
    Object.assign(keys.style, { position: 'absolute', left: '50%', bottom: '72px', display: 'flex', gap: '6px', opacity: '0', transform: 'translateX(-50%)' });
    layer.append(keys, pointer);
    doc.body.appendChild(layer);
    // VS Code appends [Administrator] to the title when it runs elevated, as everything does in Windows
    // Sandbox with UAC off. That says something about the recording machine, not the extension.
    const titleBar = doc.querySelector('.part.titlebar');
    if (titleBar) {
        const strip = () => {
            const walker = doc.createTreeWalker(titleBar, 4);
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                if (/ \[(Administrator|Superuser)\]/.test(node.nodeValue)) {
                    node.nodeValue = node.nodeValue.replace(/ \[(Administrator|Superuser)\]/g, '');
                }
            }
        };
        new globalThis.MutationObserver(strip).observe(titleBar, { subtree: true, childList: true, characterData: true });
        strip();
    }
    let position = { x: start.x, y: start.y };
    const place = point => `translate(${point.x - 1.5}px, ${point.y - 1.5}px)`;
    pointer.style.transform = place(position);
    globalThis.__readmePreview = {
        move(x, y, duration) {
            const from = place(position);
            position = { x, y };
            pointer.getAnimations().forEach(animation => animation.cancel());
            pointer.style.transform = place(position);
            if (duration > 0) {
                pointer.animate([{ transform: from }, { transform: place(position) }], { duration, easing: 'cubic-bezier(0.45, 0, 0.25, 1)' });
            }
        },
        ripple() {
            const ring = doc.createElement('div');
            Object.assign(ring.style, { position: 'absolute', left: `${position.x - 15}px`, top: `${position.y - 15}px`, width: '30px', height: '30px', borderRadius: '50%', border: '2px solid rgba(0, 120, 212, 0.95)', background: 'rgba(0, 120, 212, 0.3)' });
            layer.insertBefore(ring, pointer);
            ring.animate([{ transform: 'scale(0.35)', opacity: 1 }, { transform: 'scale(1.25)', opacity: 0 }], { duration: 520, easing: 'ease-out', fill: 'forwards' }).finished.then(() => ring.remove(), () => ring.remove());
        },
        keys(labels, duration) {
            keys.replaceChildren(...labels.map(label => {
                const cap = doc.createElement('span');
                cap.textContent = label;
                Object.assign(cap.style, { padding: '7px 13px', borderRadius: '7px', background: 'rgba(37, 37, 38, 0.94)', border: '1px solid rgba(255, 255, 255, 0.28)', boxShadow: '0 2px 0 rgba(255, 255, 255, 0.12), 0 8px 22px rgba(0, 0, 0, 0.5)', color: '#ffffff', font: '600 18px "Segoe UI", system-ui, sans-serif', letterSpacing: '0.2px' });
                return cap;
            }));
            keys.getAnimations().forEach(animation => animation.cancel());
            keys.animate([
                { opacity: 0, transform: 'translateX(-50%) translateY(8px)' },
                { opacity: 1, transform: 'translateX(-50%) translateY(0)', offset: 0.1 },
                { opacity: 1, transform: 'translateX(-50%) translateY(0)', offset: 0.85 },
                { opacity: 0, transform: 'translateX(-50%) translateY(0)' }
            ], { duration, fill: 'forwards' });
        },
        hide() {
            layer.style.visibility = 'hidden';
        },
        show() {
            layer.style.visibility = 'visible';
        }
    };
}

const KEY_NAMES = { Control: 'Ctrl', Meta: 'Cmd', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Escape: 'Esc' };

/** Drives the workbench window: an animated pointer for every mouse action, key caps for shortcuts, and the screencast. */
class Driver {
    constructor(page, cdp, frames) {
        this.page = page;
        this.cdp = cdp;
        this.frames = frames;
        this.pointer = { x: VIEWPORT.width * 0.62, y: VIEWPORT.height * 0.55 };
        this.recording = { start: 0, active: false, frames: [], cuts: [], count: 0 };
        this.cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
            this.cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined);
            if (this.recording.active) {
                this.addFrame(data, metadata.timestamp ? metadata.timestamp * 1000 : Date.now());
            }
        });
    }

    /** Fixes the viewport, pretends the window has focus and draws the overlay; needed again after a reload. */
    async prepareWindow() {
        await this.page.locator('.monaco-workbench .part.statusbar').waitFor({ state: 'visible', timeout: 120000 });
        await this.cdp.send('Emulation.setDeviceMetricsOverride', { width: VIEWPORT.width, height: VIEWPORT.height, deviceScaleFactor: 1, mobile: false });
        await this.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
        await this.page.evaluate(installOverlay, this.pointer);
        await delay(500);
    }

    addFrame(data, timestamp) {
        const file = path.join(this.frames, `${String(++this.recording.count).padStart(5, '0')}.png`);
        writeFileSync(file, Buffer.from(data, 'base64'));
        this.recording.frames.push({ file, t: Math.max(0, timestamp - this.recording.start) });
    }

    async screenshot() {
        return (await this.cdp.send('Page.captureScreenshot', { format: 'png' })).data;
    }

    async startRecording() {
        this.recording.start = Date.now();
        this.recording.active = true;
        this.addFrame(await this.screenshot(), Date.now());
        await this.cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
    }

    async stopRecording() {
        await this.cdp.send('Page.stopScreencast');
        this.addFrame(await this.screenshot(), Date.now());
        this.recording.active = false;
    }

    /** Runs `work` and leaves what it shows, plus `lead` milliseconds before it, out of the GIF, e.g. a window reload. */
    async cut(work, { lead = 0 } = {}) {
        const from = Math.max(0, Date.now() - this.recording.start - lead);
        await work();
        this.recording.cuts.push([from, Date.now() - this.recording.start]);
    }

    /** Marks the current document, so that `waitForReload` can tell when the window reloaded. */
    async markDocument() {
        await this.page.evaluate(() => {
            globalThis.document.documentElement.dataset.readmePreviewStale = 'true';
        });
    }

    /** Waits until the document marked by `markDocument` is replaced, i.e. the window started to reload. */
    async waitForReload(timeout = 60000) {
        await waitFor('the window to reload', async () => {
            try {
                return await this.page.evaluate(() => globalThis.document.documentElement.dataset.readmePreviewStale !== 'true');
            } catch {
                return true;
            }
        }, timeout);
    }

    /** Restarts the screencast after a reload replaced the page's renderer. */
    async resumeAfterReload() {
        await this.prepareWindow();
        if (this.recording.active) {
            await this.cdp.send('Page.stopScreencast').catch(() => undefined);
            this.addFrame(await this.screenshot(), Date.now());
            await this.cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
        }
    }

    /** Debug snapshot outside the recording. */
    async snapshot(file) {
        writeFileSync(file, Buffer.from(await this.screenshot(), 'base64'));
    }

    wait(milliseconds) {
        return delay(milliseconds);
    }

    async point(target, { offsetX = 0, offsetY = 0, anchor = 'center' } = {}) {
        if (typeof target.x === 'number' && typeof target.y === 'number') {
            return { x: target.x + offsetX, y: target.y + offsetY };
        }
        await target.waitFor({ state: 'visible' });
        const box = await target.boundingBox();
        if (!box) {
            throw new Error('The target has no bounding box.');
        }
        const x = anchor === 'left' ? box.x + Math.min(24, box.width / 2) : box.x + box.width / 2;
        return { x: Math.round(x + offsetX), y: Math.round(box.y + box.height / 2 + offsetY) };
    }

    /** Glides the pointer to `target` (a locator or a point); the real mouse follows the same path. */
    async move(target, { duration, ...options } = {}) {
        const to = await this.point(target, options);
        const from = this.pointer;
        const distance = Math.hypot(to.x - from.x, to.y - from.y);
        const time = duration ?? Math.round(Math.min(900, Math.max(300, distance * 1.1)));
        await this.page.evaluate(([x, y, ms]) => {
            globalThis.__readmePreview?.move(x, y, ms);
        }, [to.x, to.y, time]);
        const steps = Math.max(2, Math.round(time / 40));
        for (let step = 1; step <= steps; step++) {
            const progress = step / steps;
            const eased = progress < 0.5 ? 2 * progress * progress : 1 - (-2 * progress + 2) ** 2 / 2;
            await this.page.mouse.move(from.x + (to.x - from.x) * eased, from.y + (to.y - from.y) * eased);
            await delay(time / steps);
        }
        this.pointer = to;
    }

    async click(target, options = {}) {
        await this.move(target, options);
        await delay(options.settle ?? 120);
        await this.page.evaluate(() => {
            globalThis.__readmePreview?.ripple();
        });
        await this.page.mouse.down({ button: options.button ?? 'left' });
        await delay(70);
        await this.page.mouse.up({ button: options.button ?? 'left' });
    }

    hover(target, options = {}) {
        return this.move(target, options);
    }

    async showKeys(shortcut, duration = 1300) {
        const labels = shortcut.split('+').map(key => KEY_NAMES[key] ?? (key.length === 1 ? key.toUpperCase() : key));
        await this.page.evaluate(([list, ms]) => {
            globalThis.__readmePreview?.keys(list, ms);
        }, [labels, duration]);
    }

    /** Presses a key or shortcut, showing it as key caps unless `show` is false. */
    async press(shortcut, { show = true } = {}) {
        if (show) {
            await this.showKeys(shortcut);
            await delay(180);
        }
        await this.page.keyboard.press(shortcut);
    }

    async type(text, { delay: perKey = 70 } = {}) {
        await this.page.keyboard.type(text, { delay: perKey });
    }

    quickInput() {
        return this.page.locator('.quick-input-widget');
    }

    quickPickItem(text) {
        return this.page.locator('.quick-input-widget .monaco-list-row').filter({ hasText: text }).first();
    }

    /** Opens the command palette, types `query` and runs the entry whose label contains `label`. */
    async runCommand(query, label, { show = true } = {}) {
        await this.press('Control+Shift+P', { show });
        await this.quickInput().waitFor({ state: 'visible' });
        await delay(show ? 350 : 100);
        await this.type(query, { delay: show ? 70 : 0 });
        const item = this.page.locator('.quick-input-widget .monaco-list-row.focused').filter({ hasText: label });
        await item.waitFor({ state: 'visible' });
        await delay(show ? 450 : 100);
        await this.page.keyboard.press('Enter');
    }

    /** Quick Open a file by its workspace-relative path, outside the recording. */
    async openFile(relativePath) {
        await this.page.keyboard.press('Control+P');
        await this.quickInput().waitFor({ state: 'visible' });
        await this.type(relativePath, { delay: 0 });
        await this.page.locator('.quick-input-widget .monaco-list-row.focused').waitFor({ state: 'visible' });
        await delay(300);
        await this.page.keyboard.press('Enter');
        await this.page.locator('.tabs-container .tab.active').filter({ hasText: path.basename(relativePath) }).waitFor({ state: 'visible' });
    }

    /** The first visible row of a list or tree whose label is exactly `name`. */
    treeItem(name, scope = '.monaco-workbench') {
        return this.page.locator(`${scope} .monaco-list-row`).filter({ visible: true, has: this.page.locator('.label-name', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) }).first();
    }

    explorerItem(name) {
        return this.treeItem(name, '.explorer-folders-view');
    }

    statusBarItem(text) {
        return this.page.locator('.part.statusbar .statusbar-item').filter({ hasText: text }).first();
    }
}

class IsolatedVSCode {
    constructor(work) {
        this.executable = findVSCode();
        this.userData = path.join(work, 'user-data');
        this.extensions = path.join(work, 'extensions');
        this.output = '';
    }

    cli(args) {
        return run(this.executable, [cliScript(this.executable), `--user-data-dir=${this.userData}`, `--extensions-dir=${this.extensions}`, ...args], { env: cleanEnvironment({ ELECTRON_RUN_AS_NODE: '1' }) });
    }

    install(extensions) {
        for (const extension of extensions) {
            log(`Installing ${path.basename(extension)}…`);
            this.cli(['--install-extension', extension, '--force']);
        }
    }

    configure(settings) {
        const folder = path.join(this.userData, 'User');
        mkdirSync(folder, { recursive: true });
        writeFileSync(path.join(folder, 'settings.json'), JSON.stringify(settings, null, 4) + '\n');
    }

    async launch(target, environment, frames) {
        const args = [
            target,
            `--user-data-dir=${this.userData}`,
            `--extensions-dir=${this.extensions}`,
            '--remote-debugging-port=0',
            '--remote-debugging-address=127.0.0.1',
            '--skip-welcome',
            '--skip-release-notes',
            '--disable-updates',
            '--disable-workspace-trust',
            '--locale=en',
            '--new-window',
            '--disable-renderer-backgrounding',
            '--disable-backgrounding-occluded-windows',
            '--disable-features=CalculateNativeWinOcclusion'
        ];
        this.child = spawn(this.executable, args, { env: cleanEnvironment(environment), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false });
        const capture = bytes => {
            this.output = (this.output + bytes.toString()).slice(-200000);
        };
        this.child.stdout.on('data', capture);
        this.child.stderr.on('data', capture);
        const portFile = path.join(this.userData, 'DevToolsActivePort');
        const port = await waitFor('the DevTools port of VS Code', () => {
            const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(this.output);
            if (match) {
                return match[1];
            }
            return existsSync(portFile) ? readFileSync(portFile, 'utf8').split('\n')[0].trim() || undefined : undefined;
        });
        this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
        const page = await waitFor('the workbench window', () => this.browser.contexts().flatMap(context => context.pages()).find(candidate => candidate.url().includes('workbench')));
        const cdp = await page.context().newCDPSession(page);
        const driver = new Driver(page, cdp, frames);
        await driver.prepareWindow();
        return driver;
    }

    async close() {
        await this.browser?.close().catch(() => undefined);
        if (this.child && this.child.exitCode === null) {
            if (process.platform === 'win32') {
                spawnSync('taskkill', ['/pid', String(this.child.pid), '/T', '/F'], { windowsHide: true });
            } else {
                this.child.kill('SIGKILL');
            }
        }
        await delay(1500);
    }
}

/** Samples the screencast on a fixed grid, leaves out the cuts and writes a looping GIF. */
function encodeGif(recording, gif, work) {
    const frames = [];
    for (const frame of [...recording.frames].sort((a, b) => a.t - b.t)) {
        let shift = 0;
        let inside = false;
        for (const [from, to] of recording.cuts) {
            if (frame.t >= from && frame.t < to) {
                inside = true;
            } else if (frame.t >= to) {
                shift += to - from;
            }
        }
        if (!inside) {
            frames.push({ file: frame.file, t: frame.t - shift });
        }
    }
    if (frames.length === 0) {
        throw new Error('Nothing was recorded.');
    }
    const end = frames.at(-1).t + FINAL_HOLD_MS;
    const entries = [];
    let index = 0;
    for (let t = 0; t <= end; t += FRAME_MS) {
        while (index + 1 < frames.length && frames[index + 1].t <= t) {
            index++;
        }
        const last = entries.at(-1);
        if (last?.file === frames[index].file) {
            last.duration += FRAME_MS;
        } else {
            entries.push({ file: frames[index].file, duration: FRAME_MS });
        }
    }
    const quote = file => `'${file.split(path.sep).join('/').replace(/'/g, '\'\\\'\'')}'`;
    const list = ['ffconcat version 1.0', ...entries.flatMap(entry => [`file ${quote(entry.file)}`, `duration ${(entry.duration / 1000).toFixed(3)}`]), `file ${quote(entries.at(-1).file)}`].join('\n') + '\n';
    const listFile = path.join(work, 'frames.ffconcat');
    writeFileSync(listFile, list);
    mkdirSync(path.dirname(gif), { recursive: true });
    run(findFfmpeg(), [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'concat', '-safe', '0', '-i', listFile,
        '-filter_complex', '[0:v]split[a][b];[a]palettegen=max_colors=256:stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle',
        '-fps_mode', 'passthrough', '-loop', '0', gif
    ]);
    const seconds = entries.reduce((sum, entry) => sum + entry.duration, 0) / 1000;
    log(`Wrote ${gif}: ${entries.length} frames, ${seconds.toFixed(1)} s, ${(statSync(gif).size / 1024 / 1024).toFixed(2)} MB`);
}

/**
 * Packages the repository's extension, installs it (and `marketplace` extensions) into an isolated
 * VS Code, builds the demo with `prepare({ demo, git, writeFiles })`, opens what it returns and runs
 * `scenario(driver, { demo, target, git, writeFiles })`, which starts and stops the recording itself.
 * Writes `.github/preview/preview.gif`.
 */
export async function record({ script, name, marketplace = [], settings = {}, prepare, scenario }) {
    const repository = path.resolve(path.dirname(fileURLToPath(script)), '..', '..', '..');
    const demoRoot = process.env.PREVIEW_DEMO_ROOT ?? (process.platform === 'win32' ? 'C:\\Demo' : path.join(tmpdir(), 'readme-preview-demo'));
    const work = ownedDirectory(path.join(tmpdir(), `readme-preview-${name}`));
    const frames = path.join(work, 'frames');
    mkdirSync(frames);
    const vsix = path.join(tmpdir(), `readme-preview-${name}.vsix`);
    if (process.env.PREVIEW_REUSE_VSIX !== '1' || !existsSync(vsix)) {
        log('Packaging the extension…');
        run(process.execPath, [path.join(repository, 'node_modules', '@vscode', 'vsce', 'vsce'), 'package', '--no-dependencies', '--out', vsix], { cwd: repository });
    }
    const vscode = new IsolatedVSCode(work);
    vscode.install([vsix, ...marketplace]);
    vscode.configure({ ...BASE_SETTINGS, ...settings });
    const gitConfig = path.join(work, 'gitconfig');
    writeFileSync(gitConfig, GIT_CONFIG);
    const gitEnvironment = { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1' };
    const git = (cwd, ...args) => run('git', args, { cwd, env: cleanEnvironment(gitEnvironment) });
    const demo = ownedDirectory(path.join(demoRoot, name));
    log(`Building the demo in ${demo}…`);
    const target = await prepare({ demo, git, writeFiles });
    log('Launching VS Code…');
    const driver = await vscode.launch(target, gitEnvironment, frames);
    try {
        await scenario(driver, { demo, target, git, writeFiles });
    } catch (error) {
        const failure = path.join(work, 'failure.png');
        await driver.snapshot(failure).catch(() => undefined);
        writeFileSync(path.join(work, 'vscode-output.log'), vscode.output);
        throw new Error(`The scenario failed; see ${failure}`, { cause: error });
    } finally {
        await vscode.close();
    }
    encodeGif(driver.recording, path.join(repository, '.github', 'preview', 'preview.gif'), work);
    if (process.env.PREVIEW_KEEP !== '1') {
        rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    }
}
