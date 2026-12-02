import { createElement, type ReactElement } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { AcpStatusCard } from './AcpStatusCard.js'
import { ACP_STATUS_CARD_CSS } from './styles.js'

export * from './AcpStatusCard.js'
export * from '../types.js'

interface ClientContextLike {
  slots: {
    inject(slotName: string, factory: () => () => void): () => void
    register(
      options: Record<string, unknown>,
      component: (props: Record<string, unknown>) => ReactElement | null,
    ): () => void
  }
  effect(fn: () => (() => void) | void, label?: string): void
}

export const inject = ['slots']

export function apply(ctx: Context): void {
  const client = ctx as unknown as ClientContextLike
  if (!client.slots) return

  if (typeof document !== 'undefined') {
    client.effect(() => {
      const styleEl = document.createElement('style')
      styleEl.dataset.plugin = '@ai-workspace-lab/dsh-subagent-acp'
      styleEl.textContent = ACP_STATUS_CARD_CSS
      document.head.appendChild(styleEl)
      return () => {
        styleEl.remove()
      }
    }, 'dsh-subagent-acp: client styles')
  }

  client.slots.inject('bot-team.status-cards', () =>
    client.slots.register(
      { name: 'bot-team.status-cards', id: 'subagent-acp-status', order: 10 },
      () => createElement(AcpStatusCard),
    ),
  )
}
