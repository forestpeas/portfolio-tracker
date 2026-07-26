/** 带状态码的业务异常，由 index.ts 的错误中间件统一转成 JSON */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

export const badRequest = (msg: string, details?: unknown) => new HttpError(400, msg, details)
export const notFound = (msg: string) => new HttpError(404, msg)
export const conflict = (msg: string, details?: unknown) => new HttpError(409, msg, details)
export const unprocessable = (msg: string, details?: unknown) => new HttpError(422, msg, details)
