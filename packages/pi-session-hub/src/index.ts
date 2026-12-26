import type { Mail } from './mail/mailbox.js'
import type { SessionRecord } from './sessions/registry.js'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { Server } from 'node:net'
import process from 'node:process'
import { listenForMail, mailEvent, readQueue, removeMail, stopListening } from './mail/mailbox.js'
import { registerSession, unregisterSession } from './sessions/registry.js'
import { defaultTranscript, describeSessions, describeTranscript, registerSessionTools } from './sessions/tools.js'

const mailMessageType = 'session-hub:message'

interface MailDetails {
  mailId: string
  from: string
}

interface MailMessage {
  customType: string
  content: string
  display: boolean
  details: MailDetails
}

function toMessage(mail: Mail): MailMessage {
  const sender = mail.fromName === undefined ? mail.from : `"${mail.fromName}" (${mail.from})`

  return {
    customType: mailMessageType,
    content: `Message from session ${sender}; reply with session_send if it needs an answer.\n\n${mail.body}`,
    display: true,
    details: { mailId: mail.id, from: mail.from },
  }
}

export default function sessionHub(pi: ExtensionAPI): void {
  let current: { record: SessionRecord; server: Server | undefined } | undefined
  // Ids of mail handed to Pi whose queue files are still there
  const pending = new Set<string>()
  // Tracks the scan offset for queued mail confirmation so unchanged sessions skip getEntries(); undefined leafId forces a scan from entryCount
  let confirmed:
    | { sessionId: string; leafId: string | null | undefined; entryCount: number; writtenMailIds: Set<string> }
    | undefined

  function deliver(sessionId: string, startTurns: boolean): void {
    for (const mail of readQueue(sessionId)) {
      if (pending.has(mail.id)) {
        continue
      }
      pending.add(mail.id)
      pi.sendMessage(
        toMessage(mail),
        startTurns && mail.wake ? { triggerTurn: true, deliverAs: 'steer' } : { triggerTurn: false },
      )
      pi.events.emit(mailEvent, mail)
    }
  }

  // A queue file goes only once the session holds its mail: Pi sends extensions no message_end for mail written without a turn, and quitting mid-turn drops what it has not written yet
  function confirm(ctx: ExtensionContext, forceScan = false): void {
    const sessionId = ctx.sessionManager.getSessionId()
    const queued = readQueue(sessionId)
    if (queued.length === 0) {
      return
    }
    const leafId = ctx.sessionManager.getLeafId()
    if (confirmed === undefined || confirmed.sessionId !== sessionId) {
      confirmed = { sessionId, leafId: undefined, entryCount: 0, writtenMailIds: new Set() }
    }
    if (forceScan || confirmed.leafId === undefined || leafId !== confirmed.leafId) {
      const queuedIds = new Set(queued.map(mail => mail.id))
      const entries = ctx.sessionManager.getEntries()
      for (let index = confirmed.entryCount; index < entries.length; index++) {
        const entry = entries[index]
        if (entry?.type === 'custom_message' && entry.customType === mailMessageType) {
          const mailId = (entry.details as MailDetails).mailId
          if (queuedIds.has(mailId)) {
            confirmed.writtenMailIds.add(mailId)
          }
        }
      }
      confirmed.leafId = leafId
      confirmed.entryCount = entries.length
    }
    for (const mail of queued) {
      if (confirmed.writtenMailIds.has(mail.id)) {
        removeMail(mail)
        pending.delete(mail.id)
        confirmed.writtenMailIds.delete(mail.id)
      }
    }
  }

  function stopDelivery(): void {
    if (current?.server !== undefined) {
      stopListening(current.server, current.record.id)
      current.server = undefined
    }
  }

  pi.on('session_start', async (_event, ctx) => {
    confirmed = undefined
    const record: SessionRecord = {
      id: ctx.sessionManager.getSessionId(),
      file: ctx.sessionManager.getSessionFile(),
      cwd: ctx.cwd,
      name: ctx.sessionManager.getSessionName(),
      pid: process.pid,
    }
    registerSession(record)
    confirm(ctx)
    current = { record, server: await listenForMail(record.id, () => deliver(record.id, true)) }
    // A session that is only starting has no turn to steer, so queued mail joins its first one
    deliver(record.id, false)
  })

  pi.on('session_info_changed', event => {
    if (current !== undefined) {
      current.record = { ...current.record, name: event.name }
      registerSession(current.record)
    }
  })

  // Headless runs without UI exit once settled, so mail that arrived too late to steer the run is handed over here
  pi.on('agent_before_settle', (event, ctx) => {
    if (ctx.hasUI || event.outcome !== 'completed' || current === undefined) {
      return
    }
    const late = readQueue(current.record.id).filter(mail => !pending.has(mail.id))
    if (late.length === 0) {
      return
    }
    for (const mail of late) {
      pending.add(mail.id)
    }

    return {
      entries: late.map(mail => ({ type: 'custom_message' as const, ...toMessage(mail) })),
      continue: late.some(mail => mail.wake),
    }
  })

  pi.on('agent_settled', (event, ctx) => {
    confirm(ctx)
    if (!ctx.hasUI) {
      stopDelivery()
    } else if (event.aborted) {
      // Stopping a run in the TUI or an RPC client empties Pi's steering queue, dropping mail the run had not reached
      pending.clear()
      deliver(ctx.sessionManager.getSessionId(), false)
    }
  })

  pi.on('session_tree', () => {
    if (confirmed !== undefined) {
      confirmed.leafId = undefined
    }
  })

  pi.on('session_shutdown', (_event, ctx) => {
    confirm(ctx, true)
    stopDelivery()
    if (current !== undefined) {
      unregisterSession(current.record.id)
      current = undefined
    }
    pending.clear()
    confirmed = undefined
  })

  registerSessionTools(pi)

  pi.registerCommand('sessions', {
    description: 'List running sessions, or show the transcript of the session whose id follows',
    handler: async (args, ctx) => {
      if (!ctx.hasUI) {
        return
      }
      const id = args.trim()
      if (id === '') {
        ctx.ui.notify(await describeSessions(ctx), 'info')

        return
      }
      ctx.ui.notify((await describeTranscript(id, defaultTranscript)) ?? `No session has the id ${id}.`, 'info')
    },
  })
}
