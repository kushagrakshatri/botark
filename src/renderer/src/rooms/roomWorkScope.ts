/** The scope string agents pass to BotArk's lock tools so open work can be tied to one room's goal. */
export function roomWorkScope(roomId: string, taskId: string): string {
  const clean = (v: string) => v.toLowerCase().replace(/[^a-z0-9_.-]/g, '-').slice(0, 64)
  return `room:${clean(roomId)}/task:${clean(taskId)}`
}
