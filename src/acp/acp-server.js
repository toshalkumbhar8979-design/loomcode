// Agent Client Protocol (ACP) server. Supports the ACP v1 session lifecycle
// and keeps Loom's original event-polling methods for existing clients.
'use strict';

const readline = require('readline');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Session, isAbortError } = require('../core/session');
const { getToolDefinitions } = require('../tools');
const { loadConfig } = require('../config/settings');
const packageInfo = require('../../package.json');

const ACP_PROTOCOL_VERSION = 1;
const MODES = ['build', 'plan', 'chat'];
const MODE_DESCRIPTIONS = {
  build: 'Full development tools',
  plan: 'Read-only planning mode',
  chat: 'Conversation without tools',
};

function rpcError(code, message, data) {
  const error = new Error(message);
  error.rpcCode = code;
  if (data !== undefined) error.rpcData = data;
  return error;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function toolKind(name) {
  if (['read', 'glob', 'grep', 'todoread'].includes(name)) return 'read';
  if (['edit', 'write'].includes(name)) return 'edit';
  if (['bash', 'sandbox'].includes(name)) return 'execute';
  if (['webfetch', 'websearch', 'browser'].includes(name)) return 'fetch';
  return 'other';
}

function toolTitle(name, input) {
  const detail = typeof input === 'string' ? input : JSON.stringify(input || {});
  return `${name}${detail && detail !== '{}' ? `: ${detail.slice(0, 160)}` : ''}`;
}

class AcpServer {
  /**
   * @param {object} [opts]
   * @param {NodeJS.ReadableStream|any} [opts.input]
   * @param {NodeJS.WritableStream|any} [opts.output]
   * @param {() => Session|Promise<Session>} [opts.sessionFactory]
   */
  constructor(opts = {}) {
    this.input = opts.input || process.stdin;
    this.output = opts.output || process.stdout;
    this.sessionFactory = opts.sessionFactory || (() => new Session());
    /** @type {Map<string, object>} */
    this.tasks = new Map();
    this.pendingClientRequests = new Map();
    this.nextClientRequestId = 0;
    this.cwdQueue = Promise.resolve();
    this.clientCapabilities = {};
    this.initialized = false;
    this.rl = null;
  }

  start() {
    this.rl = readline.createInterface({ input: this.input, terminal: false });
    this.rl.on('line', (line) => {
      this.handleLine(line).catch((error) => {
        process.stderr.write(`[loom acp] protocol error: ${error.message || error}\n`);
      });
    });
  }

  async handleLine(line) {
    let message;
    try {
      message = JSON.parse(String(line));
    } catch {
      this.reply(null, null, { code: -32700, message: 'Parse error' });
      return;
    }

    if (!isObject(message) || message.jsonrpc !== '2.0') {
      this.reply(null, null, { code: -32600, message: 'Invalid Request' });
      return;
    }

    if (typeof message.method !== 'string') {
      if (Object.prototype.hasOwnProperty.call(message, 'result') ||
          Object.prototype.hasOwnProperty.call(message, 'error')) {
        this.handleClientResponse(message);
        return;
      }
      this.reply(message.id === undefined ? null : message.id, null, {
        code: -32600,
        message: 'Invalid Request',
      });
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
    if (hasId && message.id !== null && typeof message.id !== 'string' && typeof message.id !== 'number') {
      this.reply(null, null, { code: -32600, message: 'Invalid Request' });
      return;
    }
    if (message.params !== undefined && !isObject(message.params)) {
      if (hasId) this.reply(message.id, null, { code: -32602, message: 'Invalid params' });
      return;
    }

    const params = message.params || {};
    try {
      if (!this.initialized && message.method !== 'initialize') {
        throw rpcError(-32600, 'initialize must be called before other requests');
      }
      const result = await this.dispatch(message.method, params);
      if (hasId) this.reply(message.id, result === undefined ? null : result, null);
    } catch (error) {
      if (hasId) {
        this.reply(message.id, null, {
          code: Number.isInteger(error.rpcCode) ? error.rpcCode : -32603,
          message: error.message || String(error),
          ...(error.rpcData === undefined ? {} : { data: error.rpcData }),
        });
      } else {
        process.stderr.write(`[loom acp] notification ${message.method} failed: ${error.message || error}\n`);
      }
    }
  }

  handleClientResponse(message) {
    if (message.id === undefined || message.id === null) return;
    const key = String(message.id);
    const pending = this.pendingClientRequests.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingClientRequests.delete(key);
    if (message.error) {
      pending.reject(new Error(message.error.message || 'Client request failed.'));
    } else {
      pending.resolve(message.result || {});
    }
  }

  async dispatch(method, params) {
    const methods = {
      initialize: () => this.initialize(params),
      connect: () => this.connect(params),
      storeMessage: () => this.storeMessage(params),
      sendChatRequest: () => this.sendChatRequest(params),
      fetchAgentEvent: () => this.fetchAgentEvent(params),
      cancelCurrentTask: () => this.cancelCurrentTask(params),
      updateAgentConfig: () => this.updateAgentConfig(params),
      changeDefaultMode: () => this.changeDefaultMode(params),
      enableToolUse: () => this.enableToolUse(params),
      disposeTool: () => this.disposeTool(params),
      'session/new': () => this.sessionNew(params),
      'session/prompt': () => this.sessionPrompt(params),
      'session/cancel': () => this.sessionCancel(params),
      'session/set_mode': () => this.sessionSetMode(params),
    };
    const handler = methods[method];
    if (!handler) throw rpcError(-32601, `Method not found: ${method}`);
    return handler();
  }

  initialize(params = {}) {
    if (params.protocolVersion !== undefined &&
        (!Number.isInteger(params.protocolVersion) || params.protocolVersion < 1)) {
      throw rpcError(-32602, 'protocolVersion must be a positive integer');
    }
    this.clientCapabilities = isObject(params.clientCapabilities)
      ? params.clientCapabilities
      : {};
    this.initialized = true;

    const defs = getToolDefinitions('build');
    return {
      protocolVersion: ACP_PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        mcpCapabilities: { http: false, sse: false },
        sessionCapabilities: {},
      },
      agentInfo: {
        name: 'loom-code',
        title: 'Loom Code',
        version: packageInfo.version,
      },
      authMethods: [],
      // Compatibility fields used by Loom's original ACP-style clients.
      capabilities: { openai: true, customInstructions: true },
      toolSchemas: defs.map((definition) => ({
        type: 'function',
        function: {
          name: definition.name,
          description: definition.description,
          parameters: definition.input_schema || { type: 'object', properties: {} },
        },
      })),
      agentConfig: {
        builtInTools: defs.map((definition) => definition.name),
        customInstructions: null,
        includeAgentContext: false,
      },
    };
  }

  async sessionNew(params) {
    const cwd = this.validateCwd(params.cwd);
    if (params.mcpServers !== undefined &&
        (!Array.isArray(params.mcpServers) || params.mcpServers.length > 0)) {
      throw rpcError(-32602, 'Per-session MCP servers are not supported; configure MCP servers in Loom.');
    }
    if (Array.isArray(params.additionalDirectories) && params.additionalDirectories.length > 0) {
      throw rpcError(-32602, 'Additional session directories are not supported.');
    }
    if (params.systemPrompt !== undefined && params.systemPrompt !== null) {
      throw rpcError(-32602, 'Custom system prompts are not supported by this ACP agent.');
    }
    const task = await this.createTask(cwd);
    return {
      sessionId: task.id,
      modes: {
        currentModeId: task.mode,
        availableModes: MODES.map((id) => ({
          id,
          name: id[0].toUpperCase() + id.slice(1),
          description: MODE_DESCRIPTIONS[id],
        })),
      },
    };
  }

  async createTask(cwd, agentConfig = {}) {
    const session = await this.withCwd(cwd, () => this.sessionFactory());
    const mode = MODES.includes(agentConfig.mode) ? agentConfig.mode : 'build';
    if (typeof session.setMode === 'function') session.setMode(mode);
    if (typeof agentConfig.instructions === 'string' && agentConfig.instructions.trim()) {
      session._agentBlock = `\n\n[ACP session instructions]\n${agentConfig.instructions.trim()}\n`;
    }
    const task = {
      id: makeId('sess'),
      session,
      cwd,
      active: false,
      cancelled: false,
      mode,
      events: [],
    };
    this.tasks.set(task.id, task);
    return task;
  }

  validateCwd(cwd) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
      throw rpcError(-32602, 'cwd must be an absolute path');
    }
    let stat;
    try {
      stat = fs.statSync(cwd);
    } catch {
      throw rpcError(-32602, `Working directory does not exist: ${cwd}`);
    }
    if (!stat.isDirectory()) throw rpcError(-32602, `Working directory is not a directory: ${cwd}`);
    return path.resolve(cwd);
  }

  async withCwd(cwd, operation) {
    const previousOperation = this.cwdQueue;
    let release;
    this.cwdQueue = new Promise((resolve) => { release = resolve; });
    await previousOperation;
    const previousCwd = process.cwd();
    try {
      process.chdir(cwd);
      return await operation();
    } finally {
      process.chdir(previousCwd);
      release();
    }
  }

  runTaskInCwd(task, operation) {
    return this.withCwd(task.cwd, () =>
      task.cancelled ? { interrupted: true } : operation()
    );
  }

  async sessionPrompt(params) {
    const task = this.getTask(params.sessionId);
    if (task.active) throw rpcError(-32602, 'This session already has an active prompt.');
    if (!Array.isArray(params.prompt)) throw rpcError(-32602, 'prompt must be an array of content blocks');
    const prompt = this.promptText(params.prompt);
    if (!prompt.trim()) throw rpcError(-32602, 'prompt must contain text or resource links');

    task.active = true;
    task.cancelled = false;
    let messageId = makeId('msg');
    try {
      const response = await this.runTaskInCwd(task, () => task.session.sendUserMessage(prompt, {
        onDelta: (text) => {
          if (!messageId) messageId = makeId('msg');
          this.sessionUpdate(task, {
            sessionUpdate: 'agent_message_chunk',
            messageId,
            content: { type: 'text', text: String(text) },
          });
        },
        onReasoning: (text) => this.sessionUpdate(task, {
          sessionUpdate: 'agent_thought_chunk',
          messageId: makeId('thought'),
          content: { type: 'text', text: String(text) },
        }),
        onTool: (name, input, id) => {
          messageId = null;
          this.sessionUpdate(task, {
            sessionUpdate: 'tool_call',
            toolCallId: String(id || makeId('tool')),
            title: toolTitle(name, input),
            name,
            kind: toolKind(name),
            status: 'pending',
            rawInput: input === undefined ? null : input,
          });
        },
        onToolResult: (name, outcome, input, id) => {
          const error = outcome && outcome.error;
          const result = error || (outcome && outcome.result);
          const text = result === undefined || result === null
            ? ''
            : typeof result === 'string' ? result : JSON.stringify(result);
          this.sessionUpdate(task, {
            sessionUpdate: 'tool_call_update',
            toolCallId: String(id || makeId('tool')),
            status: error ? 'failed' : 'completed',
            content: text ? [{ type: 'content', content: { type: 'text', text } }] : [],
            rawInput: input === undefined ? null : input,
            rawOutput: result === undefined ? null : result,
          });
        },
        onPermissionRequest: (name, input, label, options, permissionKey) =>
          this.requestPermission(task, name, input, label, options, permissionKey),
      }));

      if (response && response.interrupted || task.cancelled) {
        return { stopReason: 'cancelled' };
      }
      if (response && response.type === 'error') {
        throw rpcError(-32603, String(response.content || 'Loom failed to complete the prompt.'));
      }
      if (response && response.finishReason === 'length') {
        return { stopReason: 'max_tokens' };
      }
      return { stopReason: 'end_turn' };
    } catch (error) {
      if (task.cancelled || isAbortError(error)) return { stopReason: 'cancelled' };
      throw error;
    } finally {
      task.active = false;
    }
  }

  promptText(blocks) {
    const parts = [];
    for (const block of blocks) {
      if (!isObject(block)) throw rpcError(-32602, 'Each prompt content block must be an object');
      if (block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text);
      } else if (block.type === 'resource_link' &&
                 typeof block.uri === 'string' && typeof block.name === 'string') {
        const details = [block.name, block.uri, block.description].filter(Boolean).join(' — ');
        parts.push(`[Referenced resource: ${details}]`);
      } else {
        throw rpcError(-32602, `Unsupported prompt content block: ${String(block.type || 'unknown')}`);
      }
    }
    return parts.join('\n\n');
  }

  async requestPermission(task, name, input, label, choices, permissionKey) {
    if (name === 'ask' && this.clientCapabilities.elicitation?.form != null && !choices?.length) {
      try {
        const response = await this.requestClient('elicitation/create', {
          sessionId: task.id,
          mode: 'form',
          message: String(input || label || 'Loom needs more information.'),
          requestedSchema: {
            type: 'object',
            properties: { answer: { type: 'string', title: 'Answer' } },
            required: ['answer'],
          },
        }, task.id);
        const answer = response && response.action === 'accept' && response.content &&
          typeof response.content.answer === 'string' ? response.content.answer : '';
        return { approved: !!answer, note: answer };
      } catch {
        return { approved: false, note: '' };
      }
    }

    const options = Array.isArray(choices) && choices.length
      ? choices.map((name, index) => ({
        optionId: `choice-${index}`,
        name: String(name),
        kind: 'allow_once',
      }))
      : [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ];
    try {
      const result = await this.requestClient('session/request_permission', {
        sessionId: task.id,
        toolCall: {
          toolCallId: makeId('permission'),
          title: `${toolTitle(name, input)}${label ? ` (${label})` : ''}`,
          name,
          kind: toolKind(name),
          status: 'pending',
          rawInput: { input, permissionKey },
        },
        options,
      }, task.id);
      const outcome = result && result.outcome;
      if (!outcome || outcome.outcome !== 'selected') return { approved: false, note: '' };
      const option = options.find((item) => item.optionId === outcome.optionId);
      if (!option) return { approved: false, note: '' };
      return {
        approved: option.kind === 'allow_once' || option.kind === 'allow_always',
        note: option.name,
      };
    } catch {
      return { approved: false, note: '' };
    }
  }

  requestClient(method, params, sessionId) {
    const id = `loom-client-${++this.nextClientRequestId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingClientRequests.delete(id);
        reject(new Error(`Timed out waiting for client response to ${method}`));
      }, 5 * 60 * 1000);
      this.pendingClientRequests.set(id, { resolve, reject, timer, sessionId });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  sessionUpdate(task, update) {
    this.write({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: task.id, update },
    });
  }

  sessionCancel(params) {
    const task = this.getTask(params.sessionId, params.legacyTask ? 'task' : 'session');
    task.cancelled = true;
    try { task.session.interrupt(); } catch {}
    for (const [id, pending] of this.pendingClientRequests) {
      if (pending.sessionId !== task.id) continue;
      clearTimeout(pending.timer);
      this.pendingClientRequests.delete(id);
      pending.resolve({ outcome: { outcome: 'cancelled' } });
    }
    return null;
  }

  sessionSetMode(params) {
    const task = this.getTask(params.sessionId);
    if (!MODES.includes(params.modeId)) {
      throw rpcError(-32602, `Unknown mode: ${String(params.modeId)}`);
    }
    task.session.setMode(params.modeId);
    task.mode = params.modeId;
    this.sessionUpdate(task, {
      sessionUpdate: 'current_mode_update',
      currentModeId: task.mode,
    });
    return {};
  }

  /**
   * Legacy Loom methods.
   */
  async connect(params = {}) {
    const cwd = params.cwd === undefined ? process.cwd() : this.validateCwd(params.cwd);
    const task = await this.createTask(cwd, params.agentConfig || {});
    this.pushEvent(task, 'session.updated', { type: 'created' });
    return { taskId: task.id };
  }

  storeMessage(params) {
    const task = this.getTask(params.taskId, 'task');
    const message = params.message || {};
    task.session.addMessage({
      role: message.role === 'assistant' ? 'assistant' : 'user',
      content: String(message.content || ''),
    });
    this.pushEvent(task, 'session.updated', { type: 'expanded' });
    return null;
  }

  async sendChatRequest(params) {
    const task = this.getTask(params.taskId, 'task');
    if (task.active) throw rpcError(-32602, 'Task already has an active request; wait or cancel it.');
    const text = String((params.message && params.message.content) || '');
    if (!text.trim()) throw rpcError(-32602, 'Message content is empty.');
    const requestId = makeId('req');
    const messageId = makeId('msg');
    task.active = true;
    task.cancelled = false;
    this.pushEvent(task, 'session.updated', { type: 'expanded' });
    this.runLegacyTurn(task, text, requestId, messageId);
    return { requestId };
  }

  async runLegacyTurn(task, text, requestId, messageId) {
    try {
      const response = await this.runTaskInCwd(task, () => task.session.sendUserMessage(text, {
        onDelta: (content) => this.pushEvent(task, 'agent.message', {
          messageId,
          content: { type: 'text', content: String(content) },
        }),
        onReasoning: (content) => this.pushEvent(task, 'agent.message', {
          messageId: `${messageId}-r`,
          content: { type: 'reasoning', content: String(content) },
        }),
        onTool: (toolName, input, id) => this.pushEvent(task, 'tool.use', {
          toolName,
          id: String(id || makeId('tool')),
          input,
        }),
        onToolResult: (toolName, result, input) => this.pushEvent(task, 'tool.result', {
          toolName,
          input,
          result: result && result.result != null ? result.result : (result && result.error),
        }),
      }));
      this.pushEvent(task, 'session.updated', { type: 'expanded' });
      if (response && response.interrupted || task.cancelled) {
        this.pushEvent(task, 'request.error', { requestId, message: '(interrupted)' });
      } else if (response && response.type === 'error') {
        this.pushEvent(task, 'request.error', { requestId, message: String(response.content || '') });
      } else {
        this.pushEvent(task, 'agent.message.completed', { messageId });
        this.pushEvent(task, 'request.completed', {
          requestId,
          response: { type: 'text', text: String(response && response.content || '') },
        });
      }
    } catch (error) {
      this.pushEvent(task, 'session.updated', { type: 'expanded' });
      this.pushEvent(task, 'request.error', {
        requestId,
        message: isAbortError(error) ? '(interrupted)' : error.message || String(error),
      });
    } finally {
      task.active = false;
    }
  }

  fetchAgentEvent(params) {
    const task = this.getTask(params.taskId, 'task');
    const cursor = Number(params.cursor || 0);
    if (!Number.isInteger(cursor) || cursor < 0 || cursor > task.events.length) {
      throw rpcError(-32602, 'cursor must be an integer within the available event range');
    }
    const events = task.events.slice(cursor);
    return { events, cursor: cursor + events.length };
  }

  cancelCurrentTask(params) {
    return this.sessionCancel({ sessionId: params.taskId, legacyTask: true });
  }

  updateAgentConfig(params) {
    const task = this.getTask(params.taskId, 'task');
    const agentConfig = params.agentConfig || {};
    if (typeof agentConfig.instructions === 'string' && agentConfig.instructions.trim()) {
      task.session._agentBlock = `\n\n[ACP session instructions]\n${agentConfig.instructions.trim()}\n`;
    }
    return null;
  }

  changeDefaultMode(params) {
    const task = this.getTask(params.taskId, 'task');
    if (!MODES.includes(params.mode)) throw rpcError(-32602, `Unknown mode: ${String(params.mode)}`);
    task.session.setMode(params.mode);
    task.mode = params.mode;
    return null;
  }

  enableToolUse() {
    return null;
  }

  disposeTool() {
    return null;
  }

  getTask(id, label = 'session') {
    const task = this.tasks.get(String(id));
    if (!task) throw rpcError(-32002, `Unknown ${label}: ${id}`, { sessionId: String(id) });
    return task;
  }

  pushEvent(task, event, payload) {
    const item = { id: makeId('event'), event, ...payload };
    task.events.push(item);
    return item;
  }

  reply(id, result, error) {
    const message = { jsonrpc: '2.0', id };
    if (error) message.error = error;
    else message.result = result === undefined ? null : result;
    this.write(message);
  }

  write(message) {
    try {
      this.output.write(JSON.stringify(message) + '\n');
    } catch (error) {
      process.stderr.write(`[loom acp] failed to write protocol message: ${error.message || error}\n`);
    }
  }
}

/** Print a tiny readiness line to stderr (never corrupts the stdio protocol). */
function announce() {
  const config = loadConfig();
  const location = process.env.LOOM_CONFIG_DIR || path.join(os.homedir(), '.loom', 'config.json');
  process.stderr.write(`[loom acp] started — provider: ${config.provider}, config: ${location}\n`);
}

function main() {
  announce();
  const server = new AcpServer();
  server.start();
  process.stdin.resume();
}

module.exports = { AcpServer, main };
