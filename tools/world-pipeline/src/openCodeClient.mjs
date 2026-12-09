import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { OpenCode } from '@opencode/client';

export const DEFAULT_MODEL = 'models/deepseek-v4.1-flash';
export const DEFAULT_EFFORT = 'high';

export function extractJsonObject(text) {
  const cleaned = String(text || '')
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

function waitForServerUrl(child) {
  return new Promise((resolveUrl, reject) => {
    let buffer = '';
    const onData = chunk => {
      buffer += chunk.toString('utf8');
      const match = /listening on (http:\/\/[^\s]+)/i.exec(buffer);
      if (match) {
        cleanup();
        resolveUrl(match[1]);
      }
    };
    const onExit = (code, signal) => {
      cleanup();
      reject(new Error(`opencode serve exited (${code ?? signal}): ${buffer.slice(0, 300)}`));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for opencode serve'));
    }, 30000);
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('exit', onExit);
      child.off('error', reject);
    };
    child.stdout.on('data', onData);
    child.once('exit', onExit);
    child.once('error', reject);
  });
}

export async function createOpenCodeAgentServer({
  agentName,
  systemPrompt,
  extraAgents = {},
  model = DEFAULT_MODEL,
  reasoningEffort = DEFAULT_EFFORT,
  workDir = process.cwd(),
}) {
  const password = randomBytes(24).toString('hex');
  const denyAll = [{ action: '*', resource: '*', effect: 'deny' }];
  const slash = model.indexOf('/');
  const providerID = model.slice(0, slash);
  const modelID = model.slice(slash + 1);
  // Register a clean effort-<level> variant sending only { reasoning_effort } so we don't inherit
  // any incompatible body fields (e.g. `thinking`) from global opencode.json variants.
  const variantID = reasoningEffort ? `effort-${reasoningEffort}` : undefined;
  const agentModel = { providerID, model: modelID, ...(variantID ? { variant: variantID } : {}) };
  const agents = {
    [agentName]: {
      mode: 'primary',
      model: agentModel,
      permissions: denyAll,
      steps: 100,
      system: systemPrompt,
    },
  };
  for (const [name, prompt] of Object.entries(extraAgents)) {
    agents[name] = {
      mode: 'primary',
      model: agentModel,
      permissions: denyAll,
      steps: 100,
      system: prompt,
    };
  }
  const config = {
    permissions: denyAll,
    agents,
    ...(variantID
      ? {
          providers: {
            [providerID]: {
              models: {
                [modelID]: {
                  variants: [{ id: variantID, body: { reasoning_effort: reasoningEffort } }],
                },
              },
            },
          },
        }
      : {}),
  };

  const child = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
    cwd: workDir,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      OPENCODE_SERVER_PASSWORD: password,
    },
  });
  child.stderr.resume();
  const close = () => {
    try { child.kill(); } catch {}
  };
  process.once('exit', close);

  const baseUrl = await waitForServerUrl(child);
  child.stdout.resume();

  const client = OpenCode.make({
    baseUrl,
    headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` },
  });

  const modelSelection = { providerID, id: modelID, ...(variantID ? { variant: variantID } : {}) };

  async function startSession(timeoutMs = 180000, useAgent = agentName) {
    const createOpts = { signal: AbortSignal.timeout(Math.min(30000, timeoutMs)) };
    const session = await client.session.create(
      { location: { directory: workDir }, agent: useAgent, model: modelSelection, permissions: denyAll },
      createOpts,
    );
    const sessionID = session.id;
    let closed = false;

    return {
      sessionID,
      model: session.model,
      async getInfo(infoTimeoutMs = 10000) {
        return client.session.get({ sessionID }, { signal: AbortSignal.timeout(infoTimeoutMs) });
      },
      async ask(text, turnTimeoutMs = timeoutMs) {
        const opts = { signal: AbortSignal.timeout(turnTimeoutMs) };
        await client.session.prompt({ sessionID, text, resume: true }, opts);
        await client.experimental.session.wait({ sessionID }, opts);
        const messages = await client.message.list({ sessionID, order: 'desc', limit: 30 }, opts);
        // Slice messages from this turn only (everything newer than the latest user message)
        const turnMsgs = [];
        for (const m of messages.data) {
          if (m.type === 'user') break;
          turnMsgs.push(m);
        }
        const latestIdle = turnMsgs.find(m => m.type === 'idle');
        if (latestIdle?.outcome === 'failed') {
          throw new Error(latestIdle.error?.message ?? 'OpenCode session failed');
        }
        const texts = turnMsgs
          .filter(m => m.type === 'assistant')
          .toReversed()
          .flatMap(m => m.content || [])
          .filter(c => c.type === 'text' && c.text?.trim())
          .map(c => c.text);
        if (!texts.length) {
          const types = turnMsgs.map(m => `${m.type}:${(m.content || []).map(c => c.type).join(',')}`).join(' | ');
          throw new Error(`No assistant text returned (turnMsgs=${types})`);
        }
        return texts.join('\n');
      },
      async close() {
        if (closed) return;
        closed = true;
        const cleanup = { signal: AbortSignal.timeout(5000) };
        await client.session.update({ sessionID, archived: true }, cleanup).catch(() => {});
      },
    };
  }

  return {
    baseUrl,
    close() {
      process.off('exit', close);
      close();
    },
    startSession,
    async askOnce(text, timeoutMs = 180000, useAgent = agentName) {
      const sess = await startSession(timeoutMs, useAgent);
      try {
        return await sess.ask(text, timeoutMs);
      } finally {
        await sess.close();
      }
    },
  };
}
