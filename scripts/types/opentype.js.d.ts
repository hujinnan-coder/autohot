declare module "opentype.js" {
  namespace opentype {
    interface Font {
      getPath(text: string, x: number, y: number, fontSize: number): {
        getBoundingBox(): { x1: number; y1: number; x2: number; y2: number };
        toPathData(decimalPlaces: number): string;
      };
    }

    function parse(buffer: ArrayBufferLike): Font;
  }

  export default opentype;
}
