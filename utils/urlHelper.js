/**
 * Resolves a stored upload path (e.g., `/uploads/committee/file.webp`) into a full
 * client-accessible URL, respecting reverse-proxy headers (`trust proxy`, `x-forwarded-proto`,
 * `x-forwarded-prefix`) and an optional explicit `BACKEND_PUBLIC_URL` override.
 */
const formatUploadUrl = (req, assetPath, fallbackEmpty = '') => {
    if (!assetPath) return fallbackEmpty;
    const raw = String(assetPath).trim();
    if (!raw) return fallbackEmpty;
    if (raw.startsWith('data:')) {
        return raw;
    }

    // Re-normalize stored upload paths even if an older client saved an absolute localhost/http URL
    const internalUploadMatch = raw.match(/\/uploads\/(?:committee|routemap|profiles)\/[^\s?#]+/i);
    if (
        !internalUploadMatch &&
        (raw.startsWith('http://') || raw.startsWith('https://'))
    ) {
        return raw;
    }

    const relativeTarget = internalUploadMatch ? internalUploadMatch[0] : raw;
    const normalizedPath = relativeTarget.startsWith('/') ? relativeTarget : `/${relativeTarget}`;
    const explicitBase = String(process.env.BACKEND_PUBLIC_URL || '').trim().replace(/\/+$/, '');
    if (explicitBase) {
        return `${explicitBase}${normalizedPath}`;
    }

    const forwardedProto = String(req?.get?.('x-forwarded-proto') || '')
        .split(',')[0]
        .trim();
    const protocol = forwardedProto || req?.protocol || 'http';
    const host = String(req?.get?.('x-forwarded-host') || req?.get?.('host') || '')
        .split(',')[0]
        .trim();
    const rawPrefix = String(req?.get?.('x-forwarded-prefix') || '').trim();
    const prefix = rawPrefix && rawPrefix !== '/' ? `/${rawPrefix.replace(/^\/+|\/+$/g, '')}` : '';

    if (!host) {
        return `${prefix}${normalizedPath}`;
    }
    return `${protocol}://${host}${prefix}${normalizedPath}`;
};

module.exports = { formatUploadUrl };
