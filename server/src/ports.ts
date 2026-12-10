/**
 * 工具与数据层之间的端口 —— 与 `agent-core` 的 `ports/Ports.kt` 同一组契约。
 *
 * 服务端版本之所以能脱离 Android 跑起来，靠的就是这层：工具只认接口，
 * 存储换成内存实现即可（真上生产换成 Postgres / Redis 也只是换实现）。
 */

export interface Note {
  id: string
  title: string
  content: string
  createdAt: number
}

export interface Memory {
  id: string
  personaId: string
  content: string
  category: string
  importance: number
  createdAt: number
}

export interface ScheduledReminder {
  id: string
  title: string
  triggerAtMillis: number
  createdAt: number
}

export interface NoteStore {
  add(title: string, content: string): Promise<Note>
  list(): Promise<Note[]>
}

export interface MemoryStore {
  add(personaId: string, content: string, category: string, importance: number): Promise<Memory>
  list(personaId: string): Promise<Memory[]>
}

export interface ReminderGateway {
  schedule(triggerAtMillis: number, title: string): Promise<ScheduledReminder>
  list(): Promise<ScheduledReminder[]>
}

// ── 内存实现（测试、离线运行、以及作为生产实现的参考）────────────────────

let seq = 0
const nextId = (prefix: string): string => `${prefix}_${(++seq).toString(36)}`

export class InMemoryNoteStore implements NoteStore {
  private readonly notes: Note[] = []
  async add(title: string, content: string): Promise<Note> {
    const note: Note = { id: nextId('note'), title, content, createdAt: Date.now() }
    this.notes.push(note)
    return note
  }
  async list(): Promise<Note[]> {
    return [...this.notes]
  }
}

export class InMemoryMemoryStore implements MemoryStore {
  private readonly memories: Memory[] = []
  async add(personaId: string, content: string, category: string, importance: number): Promise<Memory> {
    const memory: Memory = { id: nextId('mem'), personaId, content, category, importance, createdAt: Date.now() }
    this.memories.push(memory)
    return memory
  }
  async list(personaId: string): Promise<Memory[]> {
    return this.memories.filter((m) => m.personaId === personaId)
  }
}

export class InMemoryReminderGateway implements ReminderGateway {
  private readonly reminders: ScheduledReminder[] = []
  async schedule(triggerAtMillis: number, title: string): Promise<ScheduledReminder> {
    const reminder: ScheduledReminder = { id: nextId('rem'), title, triggerAtMillis, createdAt: Date.now() }
    this.reminders.push(reminder)
    return reminder
  }
  async list(): Promise<ScheduledReminder[]> {
    return [...this.reminders]
  }
}

export interface Ports {
  notes: NoteStore
  memories: MemoryStore
  reminders: ReminderGateway
}

export function inMemoryPorts(): Ports {
  return {
    notes: new InMemoryNoteStore(),
    memories: new InMemoryMemoryStore(),
    reminders: new InMemoryReminderGateway(),
  }
}
