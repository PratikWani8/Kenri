export interface QrMatrixResult {
  version: number;
  size: number;
  mask: number;
  modules: boolean[][];
}

export declare function encodeQrMatrix(text: string): QrMatrixResult;
export declare function qrMatrixToSvgPath(modules: boolean[][]): string;
