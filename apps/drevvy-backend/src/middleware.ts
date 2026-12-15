import { createServerClient } from '@supabase/ssr'

import { dealerApiPath, dealerAuthCookieOptions, dealerSessionRefreshAllowed, refreshSupabaseSession } from '@/lib/dealer/session-refresh'
import { withSecureAuthCookie } from '@/lib/supabase/cookie-options'
import { NextResponse, type NextRequest } from 'next/server'
import { adminPreviewEnabled, isAllowlistedAdmin, safeAdminNextPath } from '@/lib/admin/access'

const SESSION_COOKIE_NAME = 'aa_session_id'
const SESSION_DURATION_MS = 30 * 60 * 1000

const MARKETING_HOSTS = new Set(['www.drevvy.com', 'drevvy.com', 'api.drevvy.com'])

function generateSessionId(): string {
  return `sess_${crypto.randomUUID()}`
}

function isIPv6Literal(value: string): boolean {
  if (!value || value.includes('%') || value.includes('[') || value.includes(']')) return false
  try {
    const hostname = new URL(`http://[${value}]/`).hostname
    return hostname.startsWith('[') && hostname.endsWith(']')
  } catch {
    return false
  }
}

export function requestHostname(host: string): string {
  let trimmed = host.trim().toLowerCase()
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']')
    const inner = end > 1 ? trimmed.slice(1, end) : ''
    const rest = end > 1 ? trimmed.slice(end + 1) : null
    if (rest !== null && (rest === '' || /^:\d+$/.test(rest)) && isIPv6Literal(inner)) {
      trimmed = inner
    }
  } else {
    trimmed = trimmed.replace(/:\d+$/, '')
  }
  if (trimmed.endsWith('.')) trimmed = trimmed.slice(0, -1)
  return trimmed
}

export function isExactAdminHost(host: string): boolean {
  return requestHostname(host) === 'admin.drevvy.com'
}

function nonProductionRuntime(env: { NODE_ENV?: string; VERCEL_ENV?: string }): boolean {
  if (env.VERCEL_ENV === 'production') return false
  if (env.NODE_ENV === 'production' && env.VERCEL_ENV !== 'preview') return false
  return true
}

function localDevHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1'
}

function previewHost(hostname: string): boolean {
  return hostname.endsWith('.vercel.app') && hostname !== 'vercel.app'
}

/**
 * Desk and admin pages are served from admin.drevvy.com.
 * Localhost and *.vercel.app stay available for dev and preview.
 * Marketing and API hosts do not serve those surfaces.
 */
export function deskSurfaceAllowed(
  host: string,
  env: { NODE_ENV?: string; VERCEL_ENV?: string } = process.env,
): boolean {
  const hostname = requestHostname(host)
  if (hostname === 'admin.drevvy.com') return true
  if (!nonProductionRuntime(env)) return false
  return localDevHost(hostname) || previewHost(hostname)
}

function isAdminHost(host: string): boolean {
  return isExactAdminHost(host)
}

function isPublicHost(host: string): boolean {
  const normalized = requestHostname(host)
  return (
    MARKETING_HOSTS.has(normalized) ||
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized.endsWith('.vercel.app')
  )
}

function dealerPath(pathname: string): boolean {
  return pathname === '/dealer' || pathname.startsWith('/dealer/')
}

function adminSurfacePath(pathname: string): boolean {
  return pathname === '/admin' || pathname.startsWith('/admin/') || pathname.startsWith('/api/admin')
}

export async function middleware(request: NextRequest) {
  const host = request.headers.get('host') || ''
  const pathname = request.nextUrl.pathname

  if ((adminSurfacePath(pathname) || dealerPath(pathname)) && !deskSurfaceAllowed(host)) {
    return new NextResponse(null, { status: 404 })
  }

  // Dealer pages and APIs must refresh the cookie session. Skipping this
  // left the access token to expire after about an hour. A cross-site fetch
  // does not get a new cookie; a document navigation still does.
  if (dealerPath(pathname) || dealerApiPath(pathname)) {
    if (!dealerSessionRefreshAllowed(request)) {
      return NextResponse.next({ request: { headers: request.headers } })
    }
    return refreshSupabaseSession(request)
  }

  let response = NextResponse.next({
    request: {
      headers: request.headers,
    },
  })

  let sessionId = request.cookies.get(SESSION_COOKIE_NAME)?.value
  if (!sessionId) {
    sessionId = generateSessionId()
    response.cookies.set(SESSION_COOKIE_NAME, sessionId, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: SESSION_DURATION_MS / 1000,
      path: '/',
    })
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  const adminPath = pathname.startsWith('/admin') || pathname.startsWith('/api/admin')

  if (adminPath && adminPreviewEnabled()) {
    return response
  }

  if (!supabaseUrl || !supabaseAnonKey) {
    if (adminPath) return new NextResponse(null, { status: 404 })
    return response
  }

  const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
    cookieOptions: dealerAuthCookieOptions(),
    cookies: {
      getAll() {
        return request.cookies.getAll()
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
        response = NextResponse.next({
          request,
        })
        cookiesToSet.forEach(({ name, value, options }) =>
          response.cookies.set(name, value, withSecureAuthCookie(options)),
        )
        if (!request.cookies.get(SESSION_COOKIE_NAME)?.value) {
          response.cookies.set(SESSION_COOKIE_NAME, sessionId!, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: 'lax',
            maxAge: SESSION_DURATION_MS / 1000,
            path: '/',
          })
        }
      },
    },
  })

  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (adminPath) {
    if (!user || !isAllowlistedAdmin(user.email)) {
      if (!user && pathname.startsWith('/admin')) {
        const authUrl = new URL('/auth', request.url)
        authUrl.searchParams.set('next', pathname)
        return NextResponse.redirect(authUrl)
      }
      return new NextResponse(null, { status: 404 })
    }
  }

  if (pathname === '/auth') {
    if (isPublicHost(host) && !isAdminHost(host)) {
      return NextResponse.redirect(new URL('/', request.url))
    }
    if (user) {
      const nextPath = safeAdminNextPath(request.nextUrl.searchParams.get('next'))
      return NextResponse.redirect(new URL(nextPath ?? '/admin', request.url))
    }
  }

  return response
}

// /cars/[listingId] is a public share page. It is not matched here, so
// www.drevvy.com and drevvy.com serve it instead of the dealer desk.
export const config = {
  matcher: [
    '/auth',
    '/auth/:path*',
    '/admin',
    '/admin/:path*',
    '/api/admin/:path*',
    '/dealer',
    '/dealer/:path*',
    '/api/dealer',
    '/api/dealer/:path*',
  ],
}
