import type { NextFunction, Request, RequestHandler, Response } from 'express'

/**
 * Express 4 不会自动捕获 async 处理器里抛出的错误（会变成 unhandled rejection
 * 并让请求挂死），所有异步路由都必须用它包一层。
 */
export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next)
  }
}
