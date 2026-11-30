// Loom Code VS Code extension
'use strict';

const vscode = require('vscode');
const { spawn, spawnSync } = require('child_process');
const readline = require('readline');
const http = require('http');

let acpClient = null;
let chatPanel = null;
let webPanel = null;
let webProc = null;
let webPort = null;
let statusItem = null;
let output = null;
let missingCliShown = false;

function outputChannel() {
  if (!output) output = vscode.window.createOutputChannel('Loom Code');
  return output;
}

function workspaceRoot() {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function loomMissing() {
  const result = spawnSync(
    process.platform === 'win32' ? 'where' : 'which',
    ['loom'],
    { encoding: 'utf8', windowsHide: true }
  );
  return result.status !== 0;
}

async function showMissingCliWarning() {
  if (missingCliShown) return;
  missingCliShown = true;
  const choice = await vscode.window.showWarningMessage(
    'Loom CLI is not available on PATH.',
    'Install Loom',
    'Show Instructions'
  );
  if (choice === 'Install Loom') {
    vscode.env.openExternal(vscode.Uri.parse('https://www.npmjs.com/package/loom-agent'));
  } else if (choice === 'Show Instructions') {
    const channel = outputChannel();
    channel.appendLine('Install Loom Code:');
    channel.appendLine('  npm install -g loom-agent');
    channel.appendLine('');
    channel.appendLine('Then restart VS Code or update your PATH.');
    channel.show(true);
  }
  setTimeout(() => { missingCliShown = false; }, 3000);
}

function runLoom(args, timeoutSec) {
  return new Promise((resolve) => {
    const child = spawn('loom', args, {
      shell: process.platform === 'win32',
      cwd: workspaceRoot(),
      windowsHide: true,
    });
    let text = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      resolve(text.trim() + '\n(loom: timed out)');
    }, (Number(timeoutSec) || 180) * 1000);
    child.stdout?.on('data', (data) => { text += data; });
    child.stderr?.on('data', (data) => { text += data; });
    child.on('error', () => {
      clearTimeout(timer);
      resolve('[loom] not found. Install with: npm i -g loom-agent');
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(text.trim() || `(loom exited with ${code})`);
    });
  });
}

function healthOk(port) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/api/health', timeout: 1200 },
      (res) => { res.resume(); resolve(res.statusCode === 200); }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

async function ensureWebServer(port) {
  if (webProc && webProc.exitCode === null && webPort === port && await healthOk(port)) {
    return port;
  }
  await stopWebServer();
  const channel = outputChannel();
  channel.appendLine(`[loom web] starting on 127.0.0.1:${port}`);
  webProc = spawn('loom', ['web', '--port', String(port), '--no-open'], {
    shell: process.platform === 'win32',
    cwd: workspaceRoot(),
    windowsHide: true,
  });
  webProc.stdout?.on('data', (data) => channel.append(`[loom web] ${data}`));
  webProc.stderr?.on('data', (data) => channel.append(`[loom web!] ${data}`));
  webProc.on('exit', (code) => {
    channel.appendLine(`[loom web] exited (${code})`);
    webProc = null;
    webPort = null;
    updateStatus(false);
  });
  for (let i = 0; i < 40; i++) {
    if (!webProc) break;
    if (await healthOk(port)) {
      webPort = port;
      return port;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`loom web did not become healthy on port ${port}. Check the Loom Code output channel.`);
}

async function stopWebServer() {
  if (!webProc) return false;
  try { webProc.kill(); } catch {}
  webProc = null;
  webPort = null;
  if (webPanel) webPanel.dispose();
  updateStatus(false);
  return true;
}

function updateStatus(running) {
  if (!statusItem) return;
  statusItem.text = running ? '$(radio-tower) Loom' : '$(sparkle) Loom';
  statusItem.tooltip = running
    ? `Loom Code — local UI running${webPort ? ` on port ${webPort}` : ''}`
    : 'Loom Code — open chat';
}

class AcpClient {
  constructor() {
    this.child = null;
    this.pending = new Map();
    this.requestId = 0;
  }

  async start() {
    if (this.child && this.child.exitCode === null) return;
    this.child = spawn('loom', ['acp'], {
      shell: process.platform === 'win32',
      cwd: workspaceRoot(),
      windowsHide: true,
    });
    const channel = outputChannel();
    this.child.stderr?.on('data', (data) => channel.append(`[loom acp] ${data}`));
    readline.createInterface({ input: this.child.stdout, terminal: false }).on('line', (line) => {
      try {
        const message = JSON.parse(line);
        if (message.id != null && this.pending.has(message.id)) {
          const { resolve } = this.pending.get(message.id);
          this.pending.delete(message.id);
          resolve(message);
        }
      } catch {}
    });
    this.child.on('exit', (code) => {
      channel.appendLine(`[loom acp] exited (${code})`);
      this.child = null;
      for (const { reject } of this.pending.values()) reject(new Error('Loom ACP server stopped.'));
      this.pending.clear();
    });
    await this.send('initialize');
  }

  send(method, params) {
    return new Promise((resolve, reject) => {
      if (!this.child) {
        reject(new Error('Loom ACP is not running.'));
        return;
      }
      const id = ++this.requestId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Loom ACP timed out waiting for ${method}.`));
      }, 30000);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }) + '\n');
    });
  }

  async connect(mode) {
    await this.start();
    const response = await this.send('connect', {
      agentConfig: { mode, instructions: 'You are operating in a VS Code workspace. Prefer precise, repository-aware edits and cite file paths.' },
    });
    if (response.error) throw new Error(response.error.message);
    return response.result.taskId;
  }

  async cancel(taskId) {
    await this.send('cancelCurrentTask', { taskId });
  }

  dispose() {
    if (this.child) {
      try { this.child.kill(); } catch {}
    }
    this.child = null;
    this.pending.clear();
  }
}

function selectionPrompt(question) {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return question;
  const selected = editor.selection.isEmpty ? '' : editor.document.getText(editor.selection);
  if (!selected) return question;
  const relative = vscode.workspace.asRelativePath(editor.document.uri, false);
  const start = editor.selection.start.line + 1;
  const end = editor.selection.end.line + 1;
  return `${question}\n\nFile: ${relative} (lines ${start}-${end})\n\`\`\`\n${selected}\n\`\`\``;
}

function chatHtml(panel) {
  const nonce = String(Date.now());
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
:root{color-scheme:light dark}*{box-sizing:border-box}body{margin:0;height:100vh;font:13px var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background)}
#app{height:100%;display:flex;flex-direction:column}header{height:44px;display:flex;align-items:center;gap:10px;padding:0 14px;border-bottom:1px solid var(--vscode-panel-border)}
header strong{font-size:14px}header span{margin-left:auto;color:var(--vscode-descriptionForeground)}
#messages{flex:1;overflow:auto;padding:16px}.message{max-width:850px;margin:0 0 14px;padding:10px 12px;border-radius:8px;white-space:pre-wrap;line-break:anywhere}
.user{margin-left:16%;background:var(--vscode-button-secondaryBackground)}.assistant{margin-right:16%;border:1px solid var(--vscode-panel-border)}
.tool{font-size:12px;color:var(--vscode-descriptionForeground);border-left:2px solid var(--vscode-charts-blue);padding-left:8px}.error{color:var(--vscode-errorForeground)}
#composer{display:flex;gap:8px;padding:10px;border-top:1px solid var(--vscode-panel-border)}textarea{flex:1;resize:none;height:58px;padding:9px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border)}
button{min-width:72px;color:var(--vscode-button-foreground);background:var(--vscode-button-background);border:0;border-radius:3px}button:hover{background:var(--vscode-button-hoverBackground)}
</style></head><body><div id="app">
<header><strong>Loom Code</strong><span id="state">Connecting</span></header>
<div id="messages"></div>
<div id="composer"><textarea id="input" placeholder="Ask Loom..."></textarea><button id="send">Send</button></div>
</div><script nonce="${nonce}">
const vscode=acquireVsCodeApi(),messages=document.getElementById('messages'),input=document.getElementById('input'),send=document.getElementById('send'),state=document.getElementById('state');
let assistant=null;
function add(text,kind){const el=document.createElement('div');el.className='message '+kind;el.textContent=text;messages.appendChild(el);messages.scrollTop=messages.scrollHeight;return el}
send.onclick=()=>{const text=input.value.trim();if(!text||send.disabled)return;add(text,'user');assistant=add('','assistant');input.value='';send.disabled=true;state.textContent='Working';vscode.postMessage({type:'send',text})};
input.onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey){e.prevent();send.onclick()}};
window.addEventListener('message',e=>{const m=e.data;if(m.type==='ready'){state.textContent='Ready'}if(m.type==='delta'&&assistant){assistant.textContent+=m.text;messages.scrollTop=messages.scrollHeight}if(m.type==='tool'){add('Tool: '+m.tool,'tool')}if(m.type==='done'){send.disabled=false;state.textContent='Ready';assistant=null}if(m.type==='error'){send.disabled=false;state.textContent='Error';add(m.text,'error')}});
vscode.postMessage({type:'ready'});
</script></body></html>`;
}

function activate(context) {
  const channel = outputChannel();

  const openChatTerminal = vscode.commands.registerCommand('loomcode.openTerminal', async () => {
    if (loomMissing()) return showMissingCliWarning();
    const terminal = vscode.window.createTerminal({ name: 'Loom Code', cwd: workspaceRoot() });
    terminal.show(true);
    terminal.sendText('loom', true);
  });

  const askSelection = vscode.commands.registerCommand('loomcode.ask', async () => {
    if (loomMissing()) return showMissingCliWarning();
    const editor = vscode.window.activeTextEditor;
    const question = await vscode.window.showInputBox({
      prompt: editor && !editor.selection.isEmpty ? 'Ask Loom about the selection' : 'Ask Loom',
      placeHolder: 'Explain, fix, test, or review this code',
    });
    if (!question) return;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Asking Loom...' },
      async () => {
        const timeout = Number(vscode.workspace.getConfiguration('loomcode').get('printTimeoutSeconds')) || 180;
        const answer = await runLoom(['-p', selectionPrompt(question)], timeout);
        channel.appendLine(`── ${new Date().toLocaleTimeString()} ──────────────────`);
        channel.appendLine(`Q: ${question}`);
        channel.appendLine(answer);
        channel.appendLine('');
        channel.show(true);
      }
    );
  });

  const openChat = vscode.commands.registerCommand('loomcode.openChat', async () => {
    if (loomMissing()) return showMissingCliWarning();
    if (chatPanel) {
      chatPanel.reveal(vscode.ViewColumn.Beside);
      return;
    }
    chatPanel = vscode.window.createWebviewPanel(
      'loomcodeChat', 'Loom Chat', vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    chatPanel.onDidDispose(() => { chatPanel = null; });
    chatPanel.webview.html = chatHtml(chatPanel);

    const mode = vscode.workspace.getConfiguration('loomcode').get('chatMode') || 'build';
    acpClient = acpClient || new AcpClient();
    let taskId = null;
    let cursor = 0;
    let busy = false;
    chatPanel.webview.onDidReceiveMessage(async (message) => {
      if (message.type === 'ready') {
        try {
          taskId = await acpClient.connect(mode);
          chatPanel?.webview.postMessage({ type: 'ready' });
        } catch (error) {
          chatPanel?.webview.postMessage({ type: 'error', text: error.message });
        }
      }
      if (message.type === 'send' && taskId && !busy) {
        busy = true;
        try {
          const response = await acpClient.send('sendChatRequest', {
            taskId,
            message: { content: selectionPrompt(message.text) },
          });
          if (response.error) throw new Error(response.error.message);
          cursor = 0;
          const started = Date.now();
          while (busy) {
            if (Date.now() - started > 180000) throw new Error('Loom request timed out.');
            const eventResponse = await acpClient.send('fetchAgentEvent', { taskId, cursor });
            if (eventResponse.error) throw new Error(eventResponse.error.message);
            cursor = eventResponse.result.cursor;
            let terminal = false;
            for (const event of eventResponse.result.events) {
              if (event.event === 'agent.message' && event.content?.type === 'text') {
                chatPanel?.webview.postMessage({ type: 'delta', text: event.content.content || '' });
              } else if (event.event === 'tool.use') {
                chatPanel?.webview.postMessage({ type: 'tool', tool: event.toolName });
              } else if (event.event === 'request.completed' || event.event === 'request.error') {
                terminal = true;
                if (event.event === 'request.error') {
                  chatPanel?.webview.postMessage({ type: 'error', text: event.message || 'Loom request failed.' });
                }
              }
            }
            if (terminal) break;
            await new Promise((resolve) => setTimeout(resolve, 120));
          }
        } catch (error) {
          chatPanel?.webview.postMessage({ type: 'error', text: error.message });
        } finally {
          busy = false;
          chatPanel?.webview.postMessage({ type: 'done' });
        }
      }
    });
  });

  const openWebUi = vscode.commands.registerCommand('loomcode.openWebUi', async () => {
    if (loomMissing()) return showMissingCliWarning();
    const port = Number(vscode.workspace.getConfiguration('loomcode').get('webPort')) || 4399;
    try {
      await ensureWebServer(port);
      updateStatus(true);
    } catch (error) {
      vscode.window.showErrorMessage(String(error.message || error));
      channel.show(true);
      return;
    }
    if (webPanel) {
      webPanel.reveal(vscode.ViewColumn.Beside);
      return;
    }
    webPanel = vscode.window.createWebviewPanel('loomcodeWebUi', 'Loom Browser', vscode.ViewColumn.Beside, {
      enableScripts: true,
      retainContextWhenHidden: true,
    });
    webPanel.onDidDispose(() => { webPanel = null; });
    webPanel.webview.html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src http://127.0.0.1:*; style-src 'unsafe-inline'">
<style>html,body{margin:0;height:100%;overflow:hidden}iframe{border:0;width:100%;height:100%}</style></head>
<body><iframe src="http://127.0.0.1:${port}" allow="clipboard-write"></iframe></body></html>`;
  });

  const stopUi = vscode.commands.registerCommand('loomcode.stopWebUi', async () => {
    if (await stopWebServer()) vscode.window.showInformationMessage('Loom local server stopped.');
    else vscode.window.showInformationMessage('No Loom server was started by this window.');
  });

  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  statusItem.command = 'loomcode.openChat';
  statusItem.show();
  updateStatus(false);

  context.subscriptions.push(openChatTerminal, askSelection, openChat, openWebUi, stopUi, statusItem, channel);
  context.subscriptions.push({ dispose: () => { acpClient?.dispose(); stopWebServer(); } });
}

function deactivate() {
  acpClient?.dispose();
  stopWebServer();
}

module.exports = { activate, deactivate };
