'use server'

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cookies } from 'rari/headers'

export interface Todo {
  readonly id: string
  readonly text: string
  readonly completed: boolean
  readonly createdAt: string
}

const DEFAULT_TODOS: Todo[] = [
  {
    id: '1',
    text: 'Learn React Server Components',
    completed: true,
    createdAt: new Date().toISOString(),
  },
  { id: '2', text: 'Test Server Actions', completed: false, createdAt: new Date().toISOString() },
]

const SESSION_DIR = path.join(os.tmpdir(), 'rari-e2e-todo-sessions')

function sessionFile(id: string): string {
  return path.join(SESSION_DIR, `${createHash('sha256').update(id, 'utf8').digest('hex')}.json`)
}

function isTodoList(value: unknown): value is Todo[] {
  return (
    Array.isArray(value) &&
    value.every(
      (todo: unknown) =>
        typeof todo === 'object' &&
        todo !== null &&
        'id' in todo &&
        typeof todo.id === 'string' &&
        'text' in todo &&
        typeof todo.text === 'string' &&
        'completed' in todo &&
        typeof todo.completed === 'boolean',
    )
  )
}

const sessionStore = {
  get(id: string): Todo[] | undefined {
    let text: string
    try {
      text = fs.readFileSync(sessionFile(id), 'utf8')
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
      throw error
    }
    try {
      const todos: unknown = JSON.parse(text)
      return isTodoList(todos) ? todos : undefined
    } catch {
      return undefined
    }
  },
  set(id: string, todos: readonly Todo[]): void {
    fs.mkdirSync(SESSION_DIR, { recursive: true })
    const file = sessionFile(id)
    const temporary = path.join(SESSION_DIR, `${crypto.randomUUID()}.tmp`)
    fs.writeFileSync(temporary, JSON.stringify(todos))
    fs.renameSync(temporary, file)
  },
}

async function getSessionId(): Promise<string> {
  const store = await cookies()
  let sessionId = store.get('todo-session')?.value
  if (sessionId == null || sessionId === '') {
    sessionId = crypto.randomUUID()
    store.set('todo-session', sessionId, { path: '/', httpOnly: true })
  }

  return sessionId
}

async function getSessionTodos(sessionId?: string): Promise<{ id: string; todos: Todo[] }> {
  const id = sessionId ?? (await getSessionId())
  const stored = sessionStore.get(id)
  if (stored) return { id, todos: stored }

  const todos = DEFAULT_TODOS.map(t => ({ ...t }))
  sessionStore.set(id, todos)
  return { id, todos }
}

function updateSessionTodos(
  sessionId: string,
  updater: (todos: readonly Todo[]) => Todo[],
): Todo[] {
  const current = sessionStore.get(sessionId) ?? DEFAULT_TODOS.map(t => ({ ...t }))
  const next = updater(current)
  sessionStore.set(sessionId, next)
  return next
}

export async function getTodos() {
  const { todos } = await getSessionTodos()
  return [...todos]
}

export interface TodoActionState {
  readonly success: boolean
  readonly error?: string
  readonly todos?: readonly Todo[]
}

export async function addTodo(
  _prevState: TodoActionState,
  formData: FormData,
): Promise<TodoActionState> {
  const text = formData.get('text')
  if (typeof text !== 'string' || text.trim() === '') {
    const { todos } = await getSessionTodos()
    return { success: false, error: 'Todo text is required', todos }
  }

  const newTodo: Todo = {
    id: crypto.randomUUID(),
    text: text.trim(),
    completed: false,
    createdAt: new Date().toISOString(),
  }

  const id = await getSessionId()
  const todos = updateSessionTodos(id, current => [...current, newTodo])
  return { success: true, todos }
}

export async function toggleTodo(formData: FormData) {
  const todoId = formData.get('id')
  if (typeof todoId !== 'string') {
    const { todos } = await getSessionTodos()
    return { success: false, error: 'Todo not found', todos }
  }
  const id = await getSessionId()
  const { todos: currentTodos } = await getSessionTodos(id)
  if (!currentTodos.some(t => t.id === todoId)) {
    return { success: false, error: 'Todo not found', todos: currentTodos }
  }

  const todos = updateSessionTodos(id, current =>
    current.map(t => (t.id === todoId ? { ...t, completed: !t.completed } : t)),
  )

  return { success: true, todos }
}

export async function deleteTodo(formData: FormData) {
  const todoId = formData.get('id')
  if (typeof todoId !== 'string') {
    const { todos } = await getSessionTodos()
    return { success: false, error: 'Todo not found', todos }
  }
  const id = await getSessionId()
  const { todos: currentTodos } = await getSessionTodos(id)
  if (!currentTodos.some(t => t.id === todoId)) {
    return { success: false, error: 'Todo not found', todos: currentTodos }
  }

  const todos = updateSessionTodos(id, current => current.filter(t => t.id !== todoId))

  return { success: true, todos }
}

export async function clearCompleted() {
  const id = await getSessionId()
  const todos = updateSessionTodos(id, current => current.filter(t => !t.completed))
  return { success: true, todos }
}

export async function resetTodos() {
  const id = await getSessionId()
  const todos = updateSessionTodos(id, () => DEFAULT_TODOS.map(t => Object.assign({}, t)))
  return { success: true, todos }
}
