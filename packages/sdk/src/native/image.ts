import { call, encodeData, type NativeData } from './bridge.ts'

// Cuts the subject out of a picture with Apple Vision on the phone. Nothing is uploaded.
// Check has('image', 'removeBackground') first.
export const image = {
  // Answers a PNG, cropped to the subject, with a see-through background.
  removeBackground: async (picture: NativeData): Promise<Blob> => {
    const { data, type } = await call<{ data: string; type: string }>('image', 'removeBackground', { data: await encodeData(picture) })
    return new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type })
  },
}
