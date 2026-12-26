/** Photos and PDFs on their way to Claude. A photo is made small enough to travel. */
const LONGEST = 1568; // what the model sees at most: more is only weight
const MAX_PDF = 8 * 1024 * 1024;

const read = blob => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});
async function shrink(file) {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const scale = Math.min(1, LONGEST / Math.max(bitmap.width, bitmap.height));
  const canvas = Object.assign(document.createElement('canvas'), { width: Math.round(bitmap.width * scale), height: Math.round(bitmap.height * scale) });
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  // A screenshot stays sharp, and a photo stays light.
  const png = file.type === 'image/png' && canvas.toDataURL('image/png');
  return png && png.length < 1_500_000 ? png : canvas.toDataURL('image/jpeg', 0.86);
}
/** @returns {Promise<{ kind: 'image'|'pdf', name: string, url: string, base64: string, mediaType: string }>} */
export async function readAttachment(file) {
  if (file.type === 'application/pdf') {
    if (file.size > MAX_PDF) throw Object.assign(new Error('too big'), { code: 'too-big' });
    const url = await read(file);
    return { kind: 'pdf', name: file.name || 'document.pdf', url, base64: url.slice(url.indexOf(',') + 1), mediaType: 'application/pdf' };
  }
  const url = await shrink(file);
  return { kind: 'image', name: file.name || 'image', url, base64: url.slice(url.indexOf(',') + 1), mediaType: url.slice(5, url.indexOf(';')) };
}
