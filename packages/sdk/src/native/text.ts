import { call, encodeData, type NativeData } from './bridge.ts'

export type TextLine = {
  text: string
  // 0 to 1.
  confidence: number
  // Fractions of the picture; y is measured from the top.
  bounds: { x: number; y: number; width: number; height: number }
}

export type TextCode = { payload: string; symbology: string }

export type TextReading = {
  // Every line, top to bottom, joined with a newline.
  text: string
  lines: TextLine[]
  codes: TextCode[]
}

// Reads the words and barcodes in a picture with Apple Vision on the phone. Nothing is uploaded.
// Check has('text', 'read') first.
export const text = {
  // `image` is a Blob, bytes, or a file on the hob's own origin. `customWords` (at most 200)
  // helps with names the dictionary does not know.
  read: async (image: NativeData, customWords?: string[]) =>
    call<TextReading>('text', 'read', { data: await encodeData(image), ...(customWords ? { customWords } : {}) }),
}
