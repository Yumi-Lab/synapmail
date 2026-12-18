import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'
import { auth } from '@/lib/auth'
import { finishOAuth } from '@/lib/oauthFlow'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const session = await auth()
  if (!session?.user?.id) return NextResponse.redirect(new URL('/login', req.url))
  return finishOAuth(req, session.user.id, session.user.email ?? '', 'microsoft')
}
