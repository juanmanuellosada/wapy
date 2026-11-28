/**
 * Client-side storage helpers — validation only.
 * Uploads and deletions are handled by Server Actions in upload-actions.ts.
 */

export const MAX_SIZE_BYTES = 5 * 1024 * 1024; // 5MB

export type UploadError = {
  type: 'size' | 'format' | 'upload';
  message: string;
};

export function validateLogoFile(file: File): UploadError | null {
  if (file.size > MAX_SIZE_BYTES) {
    return { type: 'size', message: 'Imagen muy pesada. Máximo 5MB.' };
  }
  const allowed = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/svg+xml'];
  if (!allowed.includes(file.type)) {
    return { type: 'format', message: 'Formato no permitido. Usá PNG, JPG, WEBP, o SVG.' };
  }
  return null;
}

export function validateProductImageFile(file: File): UploadError | null {
  if (file.size > MAX_SIZE_BYTES) {
    return { type: 'size', message: 'Imagen muy pesada. Máximo 5MB.' };
  }
  // No SVG for product images
  const allowed = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp'];
  if (!allowed.includes(file.type)) {
    return { type: 'format', message: 'Formato no permitido. Usá PNG, JPG, o WEBP.' };
  }
  return null;
}
