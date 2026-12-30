import { hash } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { provider } from '../catalog.mjs'

// Approximate 50k tokens including tool definitions. Keep Pi's original session intact.
const budget = 150_000

const byteLength = value => Buffer.byteLength(JSON.stringify(value) ?? '')

function recordMetrics(payload, model, result) {
  if (process.env.GEMINI_WEB_PI_METRICS === '0') return
  try {
    const roles = {}
    const shapes = {}
    for (const message of payload.messages) {
      const role = message?.role ?? 'unknown'
      roles[role] = (roles[role] ?? 0) + byteLength(message)
      const shape = Array.isArray(message?.content) ? 'array' : typeof message?.content
      shapes[shape] = (shapes[shape] ?? 0) + 1
    }
    const tools = (payload.tools ?? []).map(tool => ({
      name: tool.function?.name ?? tool.name ?? tool.type ?? 'unknown',
      bytes: byteLength(tool),
    })).sort((a, b) => b.bytes - a.bytes)
    const directory = join(homedir(), '.gemini-web-bridge')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    appendFileSync(join(directory, 'pi-payload-metrics.jsonl'), JSON.stringify({
      at: new Date().toISOString(), model: model.id,
      totalBytes: byteLength(payload), resultBytes: byteLength(result ?? payload),
      messageCount: payload.messages.length, roleBytes: roles, contentShapes: shapes,
      toolCount: tools.length, toolBytes: tools.reduce((sum, tool) => sum + tool.bytes, 0),
      resultToolCount: result?.tools?.length ?? tools.length,
      resultToolBytes: (result?.tools ?? []).reduce((sum, tool) => sum + byteLength(tool), 0),
      largestTools: tools.slice(0, 15),
    }) + '\n', { mode: 0o600 })
  } catch {
    // Metrics must never break a model request.
  }
}

export function registerOffload(pi, baseUrl) {
  if (process.env.GEMINI_WEB_PI_OFFLOAD === '0') return
  let directory
  const deltaState = new Map()
  const messageHash = message => hash('sha256', JSON.stringify(message))
  pi.on('after_provider_response', event => {
    const headers = event.headers ?? {}
    const conversationId = headers['x-conversation-id'] ?? headers['X-Conversation-ID']
    for (const state of deltaState.values()) {
      if (event.status >= 400) state.conversationId = undefined
      else if (conversationId) state.conversationId = conversationId
    }
  })
  pi.on('provider_stream_event', event => {
    const conversationId = event.data?.conversation_id ?? event.data?.conversationId
    if (!conversationId) return
    for (const state of deltaState.values()) state.conversationId = conversationId
  })
  const offloadText = text => {
    directory ??= mkdtempSync(join(tmpdir(), 'gwb-pi-'))
    const file = join(directory, hash('sha256', text) + '.txt')
    try {
      writeFileSync(file, text, { mode: 0o600, flag: 'wx' })
    } catch (error) {
      if (error.code !== 'EEXIST' || readFileSync(file, 'utf8') !== text) throw error
    }
    return text.slice(0, 768) + '\n[Full text: ' + file + ']\n' + text.slice(-384)
  }
  pi.on('session_shutdown', () => {
    if (directory) rmSync(directory, { recursive: true, force: true })
    directory = undefined
    deltaState.clear()
  })
  pi.on('before_provider_request', ({ payload }, { model }) => {
    if (model?.provider !== provider || model.baseUrl !== baseUrl || !model.id.endsWith('-task') ||
        payload?.model !== model.id || !Array.isArray(payload.messages) || payload.tool_choice === 'none' ||
        !payload.tools?.some(tool => tool.function?.name === 'read')) return

    const usedTools = new Set(['read', 'bash', 'edit', 'write'])
    for (const message of payload.messages) {
      for (const call of message.tool_calls ?? []) {
        const name = call.function?.name ?? call.name
        if (name) usedTools.add(name)
      }
      if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if ((part?.type === 'toolCall' || part?.type === 'tool_call') && part.name) usedTools.add(part.name)
        }
      }
      if (message.role === 'tool' && message.name) usedTools.add(message.name)
    }
    const pruneTools = process.env.GEMINI_WEB_PI_TOOL_PRUNE !== '0'
    const seenTools = new Set()
    const tools = payload.tools.filter(tool => {
      const name = tool.function?.name ?? tool.name
      if (pruneTools && !usedTools.has(name)) return false
      const key = JSON.stringify(tool)
      if (seenTools.has(key)) return false
      seenTools.add(key)
      return true
    })
    const dietTools = process.env.GEMINI_WEB_PI_DIET !== '1' ? tools : tools.map(tool => {
      const description = tool.function?.description
      if (typeof description !== 'string' || description.length <= 240) return tool
      return { ...tool, function: { ...tool.function, description: description.slice(0, 240) } }
    })
    let result = dietTools.length === payload.tools.length && dietTools.every((tool, i) => tool === payload.tools[i])
      ? payload
      : { ...payload, tools: dietTools }

    if (process.env.GEMINI_WEB_PI_DIET === '1') {
      const messages = result.messages
      const system = messages.filter(message => message.role === 'system')
      const rest = messages.filter(message => message.role !== 'system')
      const firstUser = rest.find(message => message.role === 'user')
      let tail = rest.slice(-16)
      while (tail.length && tail[0].role === 'tool') tail = tail.slice(1)
      const omitted = rest.length - tail.length - (firstUser && !tail.includes(firstUser) ? 1 : 0)
      const compactSystem = system.map(message => {
        if (typeof message.content !== 'string' || message.content.length <= 12000) return message
        const fileText = offloadText(message.content)
        const path = fileText.split('[Full text: ')[1]?.split(']')[0]
        return {
          ...message,
          content: [
            'You are a coding agent working through local tools.',
            'Use read/bash/edit/write. Inspect files before editing, run relevant tests, and keep changes minimal.',
            'The full original system/context instructions are stored locally at: ' + path,
            'Read that file only if a project rule or instruction detail is needed.',
          ].join('\n'),
        }
      })
      const compiled = [...compactSystem]
      if (firstUser && !tail.includes(firstUser)) compiled.push(firstUser)
      if (omitted > 0) {
        compiled.push({
          role: 'user',
          content: '[Context compiler: ' + omitted + ' older messages omitted from this request. ' +
            'The local session remains intact; use read/bash to inspect the workspace and current files instead of relying on omitted history.]',
        })
      }
      compiled.push(...tail)
      const dietMessages = compiled.map((message, index) => {
        if (index >= compiled.length - 4 || (message.role !== 'tool' && message.role !== 'assistant')) return message
        if (typeof message.content === 'string' && message.content.length > 2048) {
          return { ...message, content: offloadText(message.content) }
        }
        if (Array.isArray(message.content)) {
          return {
            ...message,
            content: message.content.map(part =>
              typeof part?.text === 'string' && part.text.length > 2048
                ? { ...part, text: offloadText(part.text) }
                : part),
          }
        }
        return message
      })
      result = { ...result, messages: dietMessages }
    }

    let size = byteLength(result)

    if (size > budget) {
      const messages = [...result.messages]
      const recent = messages.findLastIndex(m => m.role === 'user' || m.role === 'assistant')
      for (const role of ['tool', 'assistant']) {
        for (let i = 0; i < recent && size > budget; i++) {
          const message = messages[i]
          if (message.role !== role) continue
          if (typeof message.content === 'string' && message.content.length > 2048) {
            const content = offloadText(message.content)
            size -= byteLength(message.content) - byteLength(content)
            messages[i] = { ...message, content }
          } else if (Array.isArray(message.content)) {
            let changed = false
            const content = message.content.map(part => {
              if (size <= budget || typeof part?.text !== 'string' || part.text.length <= 2048) return part
              const text = offloadText(part.text)
              size -= byteLength(part.text) - byteLength(text)
              changed = true
              return { ...part, text }
            })
            if (changed) messages[i] = { ...message, content }
          }
        }
      }
      result = { ...result, messages }
    }

    if (process.env.GEMINI_WEB_PI_DELTA === '1' && process.env.GEMINI_WEB_PI_DIET !== '1') {
      const state = deltaState.get(model.id) ?? {}
      const hashes = payload.messages.map(messageHash)
      const prefixMatches = state.hashes?.length &&
        state.hashes.every((value, index) => hashes[index] === value) &&
        payload.messages[state.hashes.length]?.role === 'assistant'
      if (state.conversationId && prefixMatches) {
        const lastAssistant = result.messages.findLastIndex(message => message.role === 'assistant')
        const delta = lastAssistant >= 0 ? result.messages.slice(lastAssistant + 1) : []
        if (delta.length && delta.every(message => message.role !== 'system')) {
          result = { ...result, messages: delta, conversation_id: state.conversationId }
        }
      }
      deltaState.set(model.id, { ...state, hashes })
    }

    recordMetrics(payload, model, result)
    return result === payload ? undefined : result
  })
}
