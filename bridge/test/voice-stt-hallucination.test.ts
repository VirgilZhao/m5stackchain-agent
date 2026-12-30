import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isHallucination } from '../src/voice/stt.js';

test('静音时的幻觉字幕被识别出来', () => {
  for (const s of ['字幕志愿者 杨栋梁', '字幕志愿者 李宗盛', '谢谢观看', '感谢大家收看', '请不吝点赞 订阅 转发 打赏支持明镜与点点栏目', 'Thank you.', '。', '嗯。']) assert.equal(isHallucination(s), true, s);
});
test('正常的话不误伤', () => {
  for (const s of ['一加一等于几。', '帮我看一下字幕文件的格式', '今天的额度还剩多少?', '谢谢你', '订阅的额度什么时候重置']) assert.equal(isHallucination(s), false, s);
});
