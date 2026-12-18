import { NextResponse } from 'next/server'
import { auth } from '@/lib/auth'
import { startOAuth } from '@/lib/oauthFlow'

export const dynamic = 'force-dynamic'

export async function GET(req: Request) {
  const session = await auth()
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  return startOAuth(req, 'microsoft')
}
