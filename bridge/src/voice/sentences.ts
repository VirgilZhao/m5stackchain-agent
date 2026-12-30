/** 句末标点。英文句号单独处理（要排除小数点和缩写）。 */
const HARD = '。！？!?；;\n';
const SOFT = '，,、：:';
const CLOSERS = '”’」』）)】》"\'';

/**
 * 把流式到达的文字切成句子，出一句交一句（用来边生成边合成）。
 * 没有句末标点但已经很长时，在逗号处切，免得第一句等太久。
 */
export class SentenceSplitter {
  private buf = '';

  constructor(
    private readonly softSplitChars = 18,
    private readonly maxChars = 80,
  ) {}

  push(delta: string): string[] {
    this.buf += delta;
    const out: string[] = [];
    for (;;) {
      const cut = this.findCut();
      if (cut < 0) break;
      const piece = this.buf.slice(0, cut).trim();
      this.buf = this.buf.slice(cut);
      if (hasContent(piece)) out.push(piece);
    }
    return out;
  }

  /** 生成结束时调用，交出剩下的部分。 */
  flush(): string[] {
    const rest = this.buf.trim();
    this.buf = '';
    return hasContent(rest) ? [rest] : [];
  }

  private findCut(): number {
    const s = this.buf;
    let soft = -1;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]!;
      let hard = HARD.includes(ch);
      if (ch === '.') {
        const prev = s[i - 1] ?? '';
        const next = s[i + 1];
        // 句号后面要有空白才算句末；还没收到下一个字符时先等等。
        if (next === undefined) return -1;
        hard = /\s/.test(next) && !/\d/.test(prev) ? true : false;
        if (hard && /\b(Mr|Mrs|Ms|Dr|vs|etc|e\.g|i\.e)$/i.test(s.slice(0, i))) hard = false;
      }
      if (hard) {
        let end = i + 1;
        let sawNewline = ch === '\n';
        while (end < s.length && (HARD.includes(s[end]!) || CLOSERS.includes(s[end]!) || s[end] === '.')) {
          if (s[end] === '\n') sawNewline = true;
          end++;
        }
        // 结尾的引号可能还没到：缓冲区正好停在标点上时，多等一个字符（见到换行就不用等了）。
        if (end === s.length && !sawNewline) return -1;
        return end;
      }
      if (SOFT.includes(ch) && i + 1 >= this.softSplitChars) soft = i + 1;
      if (soft > 0 && i + 1 >= this.softSplitChars + 4) return soft;
      if (i + 1 >= this.maxChars) return soft > 0 ? soft : i + 1;
    }
    return -1;
  }
}

function hasContent(s: string): boolean {
  return /[\p{L}\p{N}]/u.test(s);
}

/**
 * 把一句话整理成适合念出来的样子：去掉 Markdown 记号，代码块、网址和长路径不念。
 * 返回空串表示这句不用念。
 */
export function speakable(text: string): string {
  let s = text;
  s = s.replace(/```[\s\S]*?(```|$)/g, ' ');
  s = s.replace(/`([^`]*)`/g, (_m, inner: string) => (inner.length <= 24 && !/[\/\\{}<>=]/.test(inner) ? inner : ' '));
  s = s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/https?:\/\/\S+/g, ' ');
  s = s.replace(/(?:~|\.{1,2})?(?:\/[\w.@-]+){3,}\/?/g, ' ');
  s = s.replace(/^\s{0,3}(#{1,6}|[-*+]|\d+[.)])\s+/gm, '');
  s = s.replace(/[*_~#|>]+/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  return hasContent(s) ? s : '';
}
