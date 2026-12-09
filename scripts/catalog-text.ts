/** Normalize documentation text for display without decoding an entity twice. */
export function cleanCatalogText(text: string): string {
 return text.replace(/\\'/g, "'").replace(/<[^>]*>/g, ' ')
  .replace(/&(amp|quot);/g, (_match, entity: string) => entity === 'amp' ? '&' : '"')
  .replace(/[\u2013\u2014]/g, ' ').replace(/[`\r\n]/g, ' ').replace(/\s+/g, ' ').trim();
}
