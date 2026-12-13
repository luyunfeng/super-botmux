import { oneLine } from './text.js';

const all = /@(?:_all|所有人|全体成员)|<at\b[^>]*\buser_id\s*=\s*["']all["']/i;

export function hasBroadcast(text: string): boolean {
  return all.test(text);
}

/** Clean before truncation, including IDs already cut by older snapshots. */
export function feishuText(text = ''): string {
  return oneLine(text
    .replace(/<\/?card\b[^>]*>|<at\b[^>]*>[^<]*<\/at>|<\/?at\b[^>]*(?:>|$)/gi, ' ')
    .replace(/@(?:_all|所有人|全体成员)/gi, ' ')
    .replace(/[(（]\s*ou_[\w-]+(?:\.{3}|…)?\s*(?:[)）]|$)/gi, ' ')
    .replace(/\bou_[\w-]+/gi, ''));
}

export function isAcknowledgement(text: string): boolean {
  const body = feishuText(text).replace(/@[^\s，,：:。！？!?、]+/g, '')
    .replace(/[\s，,。！!、：:.~～👍🙏]/gu, '');
  return !body || (body.length <= 6 && /^(?:对[的啊]?|是的?|收到[了啦]?|好的?[呀啊哒]?|可以|行|没问题|ok(?:ay)?|嗯+|哦+|了解|明白了?|知道了|谢谢你?|多谢|辛苦了?|thanks)+$/i.test(body));
}
