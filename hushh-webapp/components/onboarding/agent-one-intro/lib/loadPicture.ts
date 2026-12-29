type Source = Pick<HTMLImageElement, 'src'> & { srcSet?: string | undefined };

const loaded = new Map<string, HTMLImageElement>();

/** Fetches and decodes a picture of a later screen, once, so that it is there when it is needed. */
export function loadPicture({ src, srcSet }: Source) {
  if (loaded.has(src)) return;
  const picture = new Image();
  loaded.set(src, picture);
  if (srcSet) picture.srcset = srcSet;
  picture.src = src;
  // A picture that does not come now is asked for again by the screen itself.
  picture.decode?.().catch(() => loaded.delete(src));
}
