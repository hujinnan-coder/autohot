import { createContext, useContext, useState, type ImgHTMLAttributes } from "react";
import { avifCandidates } from "@aihot/contracts/site";

export const CoverContext = createContext<string | null>(null);

/**
 * A proxied image whose responsive set is offered as AVIF first; browsers without AVIF load the img's own
 * candidates. The picture lays out as if the img stood alone.
 */
export function Picture({ srcSet, sizes, ...img }: ImgHTMLAttributes<HTMLImageElement>) {
  const inline = useContext(CoverContext);
  // Keep the document's candidate through hydration without duplicating it in the router payload.
  const [initial] = useState(() => {
    if (img.fetchPriority !== "high" || !srcSet) return null;
    const source = import.meta.env.SSR ? null : document.querySelector("source[data-lead]");
    if (source && source.nextElementSibling?.getAttribute("src") !== img.src) return null;
    const data = inline ?? source?.getAttribute("srcset")?.split(" ")[0];
    return data && srcSet.startsWith(img.src + " ") ? { src: img.src, data } : null;
  });
  if (!srcSet) return <img sizes={sizes} {...img} />;
  const embedded = initial && initial.src === img.src ? initial.data : null;
  const avif = avifCandidates(srcSet);
  return (
    <picture className="contents">
      <source type="image/avif" data-lead={embedded ? "" : undefined} srcSet={embedded ? avif.replace(/^\S+/, embedded) : avif} sizes={sizes} />
      <img srcSet={srcSet} sizes={sizes} {...img} />
    </picture>
  );
}
