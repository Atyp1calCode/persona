import type { MemoryRecord } from '../../rag/vectorStore.js'

interface FactMetadata {
  userId?: string
  userName?: string
  username?: string
}

function parseMetadata(record: MemoryRecord): FactMetadata {
  try {
    return JSON.parse(record.metadata) as FactMetadata
  } catch {
    return {}
  }
}

/** Groups (non-global scopes) that have lore, with how many entries each holds, largest first. */
export function listFactScopes(lore: MemoryRecord[]): { scope: string; count: number }[] {
  const counts = new Map<string, number>()
  for (const r of lore) {
    if (r.sessionId !== '') counts.set(r.sessionId, (counts.get(r.sessionId) ?? 0) + 1)
  }
  return [...counts]
    .map(([scope, count]) => ({ scope, count }))
    .sort((a, b) => b.count - a.count || a.scope.localeCompare(b.scope))
}

/** Renders one group's facts as plain text, grouped by the person each fact is about. */
export function formatFacts(lore: MemoryRecord[], scope: string, title?: string): string {
  const inScope = lore.filter((r) => r.sessionId === scope)
  const heading = `Facts for ${title ?? scope} (${inScope.length})`
  if (inScope.length === 0) return `No facts recorded for ${title ?? scope}.`

  const people = new Map<string, { label: string; facts: string[] }>()
  const unattached: string[] = []
  for (const r of inScope) {
    const { userId, userName, username } = parseMetadata(r)
    if (!userId) {
      unattached.push(r.text)
      continue
    }
    const person = people.get(userId) ?? {
      label: `${userName ?? '?'}${username ? ` (@${username})` : ''} [${userId}]`,
      facts: [],
    }
    person.facts.push(r.text)
    people.set(userId, person)
  }

  const sections = [...people.values()]
    .sort((a, b) => a.label.localeCompare(b.label))
    .map((p) => `${p.label}\n${p.facts.map((f) => `• ${f}`).join('\n')}`)
  if (unattached.length > 0) {
    sections.push(`Not tied to a user\n${unattached.map((f) => `• ${f}`).join('\n')}`)
  }
  return `${heading}\n\n${sections.join('\n\n')}`
}
