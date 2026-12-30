/**
 * 极简日志，写到 stderr。
 * 约定：日志里只放事件名、工具名、状态码、百分比这类信息；
 * 不放令牌、请求头、hook 事件原文（命令里可能带密钥）。
 */
let quiet = false;

export function setQuiet(q: boolean): void {
  quiet = q;
}

export function log(scope: string, message: string): void {
  if (quiet) return;
  const ts = new Date().toISOString().slice(11, 19);
  process.stderr.write(`${ts} [${scope}] ${message}\n`);
}
