import { NextResponse, type NextRequest } from 'next/server';

/**
 * Strict Content-Security-Policy with a fresh nonce for every page. Next.js reads the nonce from
 * the request header and puts it on its own scripts; the root layout does the same for the theme
 * script. Nothing may be loaded from, or sent to, any other origin.
 */
export function contentSecurityPolicy(nonce: string, development: boolean): string {
  return [
    "default-src 'self'",
    // 'wasm-unsafe-eval' permits compiling the mesh kernel, not evaluating JavaScript.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' 'wasm-unsafe-eval'${development ? " 'unsafe-eval'" : ''}`,
    // Positioned menus, sliders and progress bars set style attributes, which nonces cannot cover.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self'",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
}

export function proxy(request: NextRequest) {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
  const policy = contentSecurityPolicy(nonce, process.env.NODE_ENV === 'development');

  const headers = new Headers(request.headers);
  headers.set('x-nonce', nonce);
  headers.set('Content-Security-Policy', policy);

  const response = NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', policy);
  return response;
}

export const config = {
  // Pages only: not the API, not the build output, not files from public/.
  matcher: ['/((?!api/|_next/static/|_next/image|.*\\.(?:ico|png|jpg|webp|svg|wasm|txt|woff2)$).*)'],
};
