import { randomBytes } from 'node:crypto'
import type { Principal } from '@aria/contracts'
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
  type WebAuthnCredential,
} from '@simplewebauthn/server'
import type { Database } from '@aria/assistant-core/platform/db'
import type { Identity, Session } from '@aria/assistant-core/contracts/access'
import { migrate } from '@aria/assistant-core/platform/migrate'

const random = () => randomBytes(32).toString('base64url')
const lifetime = 7 * 24 * 3600_000
type LocalSession = Session & {
  issued: number
  expires: number
  challenge?: { value: string; until: number; register: boolean }
}

// 本机免登录，所有标签页共享进程内的防伪令牌，不读取或修改已有的通行密钥。
export function localIdentity(principal: Principal) {
  const session = { csrf: random(), authenticated: true, registered: false }
  const identity: Identity = {
    mode: 'local',
    session: () => session,
    authenticate: () => principal,
  }
  return { identity, setupCode: null }
}

// M1 仅支持 localhost 上的单个所有者，通行密钥持久化，进程退出后会话失效。
export async function passkeyIdentity(db: Database, origin: string, principal: Principal) {
  await migrate(db, [
    {
      id: 'access/001_local_passkey',
      statements: [
        'CREATE TABLE local_passkey (id int PRIMARY KEY CHECK(id=1), credential_id text NOT NULL, public_key text NOT NULL, counter bigint NOT NULL)',
      ],
    },
  ])
  const saved = (
    await db
      .sql()
      .query<{ credential_id: string; public_key: string; counter: string }>('SELECT * FROM local_passkey WHERE id=1')
  ).rows[0]
  let credential: WebAuthnCredential | undefined = saved
    ? {
        id: saved.credential_id,
        publicKey: Uint8Array.from(Buffer.from(saved.public_key, 'base64url')),
        counter: Number(saved.counter),
      }
    : undefined
  const rpID = new URL(origin).hostname
  const setupCode = credential ? null : randomBytes(9).toString('base64url')
  const setupUntil = Date.now() + 15 * 60_000
  const sessions = new Map<string, LocalSession>()
  let attempts: number[] = []
  function open(authenticated = false) {
    for (const [key, s] of sessions) if (s.expires <= Date.now()) sessions.delete(key)
    if (sessions.size > 512) throw new Error('RATE_LIMITED')
    const id = random()
    sessions.set(id, {
      csrf: random(),
      authenticated,
      issued: Date.now(),
      registered: !!credential,
      expires: Date.now() + (authenticated ? lifetime : 15 * 60_000),
    })
    return id
  }
  function session(id: string) {
    const entry = sessions.get(id)
    if (!entry || entry.expires <= Date.now()) {
      sessions.delete(id)
      return
    }
    entry.registered = !!credential
    if (entry.authenticated) entry.expires = Date.now() + lifetime
    return entry
  }
  const identity: Identity = {
    mode: 'passkey',
    recent(id) {
      const s = session(id)
      return !!s?.authenticated && Date.now() - s.issued < 900000
    },
    open,
    session,
    logout(id) {
      sessions.delete(id)
    },
    authenticate(id) {
      return session(id)?.authenticated ? principal : null
    },
    async options(id, code) {
      const s = session(id)
      if (!s || s.authenticated) throw new Error('AUTH_FAILED')
      attempts = attempts.filter((at) => at > Date.now() - 60_000)
      if (attempts.length >= 10) throw new Error('RATE_LIMITED')
      attempts.push(Date.now())
      const register = !credential
      if (register && (Date.now() > setupUntil || !setupCode || code !== setupCode)) throw new Error('AUTH_FAILED')
      const options = credential
        ? await generateAuthenticationOptions({
            rpID,
            allowCredentials: [{ id: credential.id }],
            userVerification: 'required',
          })
        : await generateRegistrationOptions({
            rpID,
            rpName: 'Aria',
            userName: principal.userId,
            userDisplayName: 'Aria 个人助手',
            authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
          })
      s.challenge = { value: options.challenge, until: Date.now() + 120_000, register }
      return options
    },
    async verify(id, answer) {
      const s = session(id),
        challenge = s?.challenge
      if (!s || !challenge || challenge.until < Date.now() || s.authenticated) throw new Error('AUTH_FAILED')
      delete s.challenge
      const expected = {
        expectedChallenge: challenge.value,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
      }
      try {
        if (challenge.register && !credential) {
          const r = await verifyRegistrationResponse({ ...expected, response: answer as RegistrationResponseJSON })
          if (!r.verified) throw new Error()
          const key = r.registrationInfo.credential
          await db
            .sql()
            .query('INSERT INTO local_passkey VALUES(1,$1,$2,$3)', [
              key.id,
              Buffer.from(key.publicKey).toString('base64url'),
              key.counter,
            ])
          credential = key
        } else if (!challenge.register && credential) {
          const key = credential
          const response = answer as AuthenticationResponseJSON
          if (response.id !== key.id) throw new Error()
          const r = await verifyAuthenticationResponse({ ...expected, response, credential: key })
          if (!r.verified) throw new Error()
          const counter = r.authenticationInfo.newCounter
          const update = await db
            .sql()
            .query('UPDATE local_passkey SET counter=$1 WHERE id=1 AND counter=$2', [counter, key.counter])
          if (update.affectedRows !== 1) throw new Error()
          credential = { ...key, counter }
        } else throw new Error()
      } catch {
        throw new Error('AUTH_FAILED')
      }
      sessions.delete(id)
      attempts = []
      return open(true)
    },
  }
  return { identity, setupCode }
}
