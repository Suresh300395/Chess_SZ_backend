const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { formatUploadUrl } = require('../utils/urlHelper');

const makeMockReq = ({ host = 'localhost:3332', protocol = 'http', headers = {} } = {}) => ({
    protocol,
    get: (name) => {
        const key = String(name || '').toLowerCase();
        if (key in headers) return headers[key];
        if (key === 'host') return host;
        return undefined;
    }
});

describe('Upload URL formatting behind reverse proxies', () => {
    const originalPublicUrl = process.env.BACKEND_PUBLIC_URL;

    afterEach(() => {
        if (originalPublicUrl === undefined) {
            delete process.env.BACKEND_PUBLIC_URL;
        } else {
            process.env.BACKEND_PUBLIC_URL = originalPublicUrl;
        }
    });

    test('formats relative upload paths with x-forwarded-proto and x-forwarded-prefix', () => {
        delete process.env.BACKEND_PUBLIC_URL;
        const req = makeMockReq({
            host: 'tournament.adityauniversity.in',
            protocol: 'http',
            headers: {
                'x-forwarded-proto': 'https',
                'x-forwarded-prefix': '/backend'
            }
        });

        assert.equal(
            formatUploadUrl(req, '/uploads/committee/member-1.webp'),
            'https://tournament.adityauniversity.in/backend/uploads/committee/member-1.webp'
        );
    });

    test('re-normalizes previously saved localhost/http upload URLs to the current host and prefix', () => {
        delete process.env.BACKEND_PUBLIC_URL;
        const req = makeMockReq({
            host: 'tournament.adityauniversity.in',
            protocol: 'http',
            headers: {
                'x-forwarded-proto': 'https',
                'x-forwarded-prefix': '/backend'
            }
        });

        assert.equal(
            formatUploadUrl(req, 'http://localhost:3332/uploads/committee/member-1.webp'),
            'https://tournament.adityauniversity.in/backend/uploads/committee/member-1.webp'
        );
        assert.equal(
            formatUploadUrl(req, 'http://tournament.adityauniversity.in/uploads/routemap/map-1.jpg'),
            'https://tournament.adityauniversity.in/backend/uploads/routemap/map-1.jpg'
        );
    });

    test('uses BACKEND_PUBLIC_URL override when set and preserves data URIs or external CDN URLs', () => {
        process.env.BACKEND_PUBLIC_URL = 'https://tournament.adityauniversity.in/backend/';
        const req = makeMockReq();

        assert.equal(
            formatUploadUrl(req, '/uploads/committee/member-2.webp'),
            'https://tournament.adityauniversity.in/backend/uploads/committee/member-2.webp'
        );
        assert.equal(
            formatUploadUrl(req, 'data:image/webp;base64,UklGRg=='),
            'data:image/webp;base64,UklGRg=='
        );
        assert.equal(
            formatUploadUrl(req, 'https://cdn.example.com/avatar.webp'),
            'https://cdn.example.com/avatar.webp'
        );
    });
});
