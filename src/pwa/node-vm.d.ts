declare module 'node:vm' {
  export function runInNewContext(code: string, context?: Record<string, unknown>): unknown
}
