/** Minimise free text before analytics or an external classifier. Do not change the report an editor reads. */
export function redactContacts(text: string): string {
  return text.normalize("NFKC").replace(/[\u200b\u200c\ufeff]|(?<=[\p{Letter}\p{Nd}@])\u200d|\u200d(?=[\p{Letter}\p{Nd}@])/gu, "")
    .replace(/[\p{L}\p{M}\p{N}._%+-]+@[^\s@,，;；。<>]+/giu, "[邮箱]")
    .replace(/\p{Nd}{3}\/\p{Nd}{4}\/\p{Nd}{4}/gu, "[号码]")
    .replace(/(?:\+?\p{Nd}[ ().\p{Pd}−]*){7,}\p{Nd}[xX]?/gu, "[号码]")
    .replace(/https?:\/\/[^\s?#]+[?#][^\s]+/gi, "[链接]");
}
