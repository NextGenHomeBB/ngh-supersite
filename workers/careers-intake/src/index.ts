import { getCareerRole, isRoleOpenForApplications } from '../../../data/careers'
import { isApplicationExpired, sanitizeFileName, validateUploadMagicBytes, validateUploadRequest, type UploadKind, type UploadRequest } from './security'
import { presignR2Url } from './presign'

type Env = {
  CAREERS_BUCKET: R2Bucket
  TURNSTILE_SECRET_KEY?: string
  TELEGRAM_NOTIFY_BOT_TOKEN?: string
  TELEGRAM_NOTIFY_CHAT_ID?: string
  R2_ACCOUNT_ID?: string
  R2_ACCESS_KEY_ID?: string
  R2_SECRET_ACCESS_KEY?: string
  R2_BUCKET_NAME?: string
  R2_S3_ENDPOINT?: string
  CORS_ORIGIN?: string
  ADMIN_DELETE_TOKEN?: string
  TURNSTILE_TEST_MODE?: string
}

type PresignFile = UploadRequest

type ApplicationSession = {
  appId: string
  roleSlug: string
  createdAt: string
  uploads: Array<PresignFile & { key: string }>
}

type FinalizeUpload = PresignFile & { key: string }

type FinalizeBody = {
  appId: string
  roleSlug: string
  consentAccepted: boolean
  candidate: Record<string, string>
  answers: Array<{ id: string; label: string; section: string; value: string | string[] }>
  uploads: FinalizeUpload[]
}

const PRESIGNED_PUT_EXPIRES_SECONDS = 15 * 60
const PRESIGNED_GET_EXPIRES_SECONDS = 24 * 60 * 60
const SESSION_EXPIRES_SECONDS = 30 * 60
const APP_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const APPLY_BASE_URL = 'https://apply.nghpropertygroup.com'
const SAFE_REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const REF_TOKEN_LENGTH = 4
const REF_COLLISION_ATTEMPTS = 8
const SECURITY_HEADERS = {
  'Referrer-Policy': 'no-referrer',
}

function corsHeaders(env?: Env) {
  return {
    ...SECURITY_HEADERS,
    'Access-Control-Allow-Origin': env?.CORS_ORIGIN || 'https://nghpropertygroup.com',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
  }
}

function json(data: unknown, init: ResponseInit = {}, env?: Env) {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(env),
      ...init.headers,
    },
  })
}

function badRequest(error: string, env: Env, status = 400) {
  return json({ error }, { status }, env)
}

async function readJson<T>(request: Request) {
  return (await request.json()) as T
}

function requireString(value: unknown, name: string) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required.`)
  return value.trim()
}

function randomRefToken() {
  const bytes = new Uint8Array(REF_TOKEN_LENGTH)
  crypto.getRandomValues(bytes)
  return [...bytes].map((byte) => SAFE_REF_ALPHABET[byte % SAFE_REF_ALPHABET.length]).join('')
}

// One empty marker object per reference in use, outside `applications/`. This
// replaced a scan that opened every stored metadata.json, one at a time, while
// the applicant waited: it grew with each application, and nothing was saved
// until it finished. The nightly cron keeps the markers in step with the
// applications (see reconcileRefMarkers).
const REF_MARKER_PREFIX = 'refs/'

function refMarkerKey(ref: string) {
  return `${REF_MARKER_PREFIX}${ref}`
}

async function writeRefMarker(env: Env, ref: string) {
  await env.CAREERS_BUCKET.put(refMarkerKey(ref), '{}', { httpMetadata: { contentType: 'application/json' } })
}

async function generateApplicationRef(env: Env, role: { roleCode: string }) {
  for (let attempt = 0; attempt < REF_COLLISION_ATTEMPTS; attempt += 1) {
    const ref = `${role.roleCode}-${randomRefToken()}`
    try {
      if (!(await env.CAREERS_BUCKET.head(refMarkerKey(ref)))) return ref
    } catch (error) {
      console.warn('Application ref collision check skipped:', error)
      return ref
    }
  }
  return `${role.roleCode}-${randomRefToken()}`
}

function getR2Config(env: Env) {
  const bucket = env.R2_BUCKET_NAME || 'ngh-careers-applications-dev'
  const endpoint = env.R2_S3_ENDPOINT || (env.R2_ACCOUNT_ID ? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : '')
  if (!endpoint || !env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY) {
    throw new Error('R2 signing secrets are not configured.')
  }
  return { bucket, endpoint, accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY }
}

async function verifyTurnstile(token: string, request: Request, env: Env) {
  if (!env.TURNSTILE_SECRET_KEY) {
    return { ok: env.TURNSTILE_TEST_MODE === 'true', testMode: true }
  }
  const formData = new FormData()
  formData.set('secret', env.TURNSTILE_SECRET_KEY)
  formData.set('response', token)
  const ip = request.headers.get('CF-Connecting-IP')
  if (ip) formData.set('remoteip', ip)
  const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: formData,
  })
  const result = (await response.json()) as { success?: boolean }
  return { ok: Boolean(result.success), testMode: false }
}

function objectKey(appId: string, kind: UploadKind, fileName: string) {
  const safeName = sanitizeFileName(fileName)
  if (kind === 'resume') return `applications/${appId}/${safeName}`
  return `applications/${appId}/intro-video-${safeName}`
}

function countKind(uploads: Array<{ kind: UploadKind }>, kind: UploadKind) {
  return uploads.filter((upload) => upload.kind === kind).length
}

// The resume is always required. The intro video is too, unless the role is
// registered with `videoOptional`; then zero or one video is accepted.
function hasRequiredUploads(uploads: Array<{ kind: UploadKind }>, role: ResolvedRole) {
  const videos = countKind(uploads, 'introVideo')
  if (countKind(uploads, 'resume') !== 1 || uploads.length !== 1 + videos) return false
  return videos === 1 || (videos === 0 && role.videoOptional === true)
}

function uploadsError(role: ResolvedRole) {
  return role.videoOptional
    ? 'Exactly one resume and at most one intro video are required.'
    : 'Exactly one resume and one intro video are required.'
}

function isSessionExpired(createdAt: string, now = new Date()) {
  const created = new Date(createdAt).getTime()
  return Number.isNaN(created) || created + SESSION_EXPIRES_SECONDS * 1000 < now.getTime()
}

// Worker-owned registry of currently-open roles for the redesigned site
// (ngh-website-2026). The per-role question schema lives in the frontend and
// varies per role; the Worker only needs enough to gate the submission,
// generate a reference, and set the 28-day delete clock. Add a line here to
// open a role, adjust closingDate to retire it. Roles still defined in the
// legacy data/careers.ts continue to work via the fallback in resolveRole.
//
// EVERY role the public site advertises must have a line here, or its applicants
// are turned away at /uploads/presign with "This role is not open for
// applications." — before they ever reach Turnstile, and with no trace anywhere
// except the error in their own browser. `full-stack-developer` and
// `sales-representative` shipped on nghpropertygroup.com/career without one and
// rejected every applicant until 2026-09-16; only `admin-finance-assistant` was
// ever registered here, so the failure was invisible from the one role anybody
// tested. The listing is in components/sections/career/rolesData.ts in the
// ngh-website-2026 repo — when a role is added there, add it here in the same
// change.
//
// A registered role fails exactly the same way once its closingDate passes, and
// that is the harder version to spot: the line is present, so the allowlist looks
// correct. `full-stack-developer` closed here on 2026-09-30 while it was still
// advertised, and every applicant from 1 to 18 October was turned away with the
// same message and left no record. The dates here and in rolesData.ts must move
// together, and a role must never outlive its date on the public page.
//
// The reverse drift is just as real and was live on 2026-10-18: this list still
// carried `sales-representative`, retired from the site on 2026-10-09, and
// `admin-finance-assistant`, marked applicationStatus "closed" there. A slug left
// open here after the vacancy is withdrawn keeps accepting CVs and intro videos
// for a job that no longer exists. Removing the role from rolesData.ts is half the
// change; the other half is here.
// closingDate null = open until the position is filled, which is what the site
// means by "Applications reviewed on a rolling basis". There is no sentinel date
// for this: a far-future closingDate would also push the deletion of the
// applicant's CV and intro video that far out, because retention counts from it.
// See retentionAnchorDate where the metadata is written.
//
// Third recurrence, 2026-10-19: Gilbert reported the Marketing Assistant Intern
// form could not be submitted. `marketing-assistant-intern` had been added to
// rolesData.ts and was live on the site, unregistered here. Adding the line is
// the fix; the list below is still the thing that drifts. The site publishes the
// authoritative set at /sitemap.xml (ROLES filtered on applicationStatus !==
// "closed"), so `npm run check:career-roles` now diffs that manifest against
// what this Worker actually accepts, in both directions. Run it after any
// vacancy change on either side.
// videoOptional must match `videoOptional` on the role in rolesData.ts: the site
// lets the applicant skip the video, and this Worker must then accept a CV alone.
type ResolvedRole = { slug: string; title: string; roleCode: string; closingDate: string | null; videoOptional?: boolean }

const OPEN_ROLES: ResolvedRole[] = [
  { slug: 'full-stack-developer', title: 'Full-Stack Developer', roleCode: 'JFD', closingDate: null },
  { slug: 'relationship-growth-manager', title: 'Relationship & Growth Manager', roleCode: 'RGM', closingDate: null },
  { slug: 'content-creator-intern', title: 'Content Creator Intern', roleCode: 'CCI', closingDate: null },
  { slug: 'marketing-assistant-intern', title: 'Marketing Assistant Intern', roleCode: 'MAI', closingDate: null },
  { slug: 'product-qa-project-manager', title: 'Product QA & Project Manager', roleCode: 'PQA', closingDate: null, videoOptional: true },
]

function todayInBali(now = new Date()) {
  // Bali is UTC+8; compare closingDate (YYYY-MM-DD) lexicographically.
  return new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

function resolveRole(roleSlug: string, now = new Date()): ResolvedRole | null {
  const registered = OPEN_ROLES.find((role) => role.slug === roleSlug)
  if (registered) {
    if (registered.closingDate === null) return registered
    return registered.closingDate >= todayInBali(now) ? registered : null
  }
  const legacy = getCareerRole(roleSlug)
  if (legacy && isRoleOpenForApplications(legacy, now)) {
    return { slug: legacy.slug, title: legacy.title, roleCode: legacy.roleCode, closingDate: legacy.closingDate }
  }
  return null
}

async function handlePresign(request: Request, env: Env) {
  const body = await readJson<{ appId: string; roleSlug: string; turnstileToken: string; files: PresignFile[] }>(request)
  const appId = requireString(body.appId, 'appId')
  if (!APP_ID_RE.test(appId)) return badRequest('Invalid application ID.', env)
  const roleSlug = requireString(body.roleSlug, 'roleSlug')
  const role = resolveRole(roleSlug)
  if (!role) return badRequest('This role is not open for applications.', env)
  const turnstileToken = requireString(body.turnstileToken, 'turnstileToken')
  const turnstile = await verifyTurnstile(turnstileToken, request, env)
  if (!turnstile.ok) return badRequest('Anti-bot verification failed.', env, 403)
  if (!Array.isArray(body.files) || !hasRequiredUploads(body.files, role)) return badRequest(uploadsError(role), env)

  const uploads = body.files.map((file) => {
    const validation = validateUploadRequest(file)
    if (!validation.ok) throw new Error(validation.error)
    return { ...file, key: objectKey(appId, file.kind, file.fileName) }
  })

  const r2 = getR2Config(env)
  const presignedUploads = await Promise.all(
    uploads.map(async (upload) => ({
      kind: upload.kind,
      key: upload.key,
      uploadUrl: await presignR2Url({
        method: 'PUT',
        endpoint: r2.endpoint,
        bucket: r2.bucket,
        key: upload.key,
        accessKeyId: r2.accessKeyId,
        secretAccessKey: r2.secretAccessKey,
        expiresSeconds: PRESIGNED_PUT_EXPIRES_SECONDS,
      }),
    })),
  )

  const session: ApplicationSession = {
    appId,
    roleSlug,
    createdAt: new Date().toISOString(),
    uploads,
  }
  await env.CAREERS_BUCKET.put(`applications/${appId}/session.json`, JSON.stringify(session), {
    httpMetadata: { contentType: 'application/json' },
  })

  return json({ appId, expiresAt: new Date(Date.now() + PRESIGNED_PUT_EXPIRES_SECONDS * 1000).toISOString(), uploads: presignedUploads }, {}, env)
}

async function readFirstBytes(bucket: R2Bucket, key: string, bytes = 16) {
  const object = await bucket.get(key, { range: { offset: 0, length: bytes } })
  if (!object) return null
  return new Uint8Array(await object.arrayBuffer())
}

async function validateStoredUpload(env: Env, upload: FinalizeUpload) {
  const object = await env.CAREERS_BUCKET.head(upload.key)
  if (!object) return { ok: false as const, error: `${upload.kind} upload is missing.` }
  const requestValidation = validateUploadRequest(upload)
  if (!requestValidation.ok) {
    await env.CAREERS_BUCKET.delete(upload.key)
    return requestValidation
  }
  const expectedMax = upload.kind === 'resume' ? 10 * 1024 * 1024 : 100 * 1024 * 1024
  if (object.size <= 0 || object.size > expectedMax) {
    await env.CAREERS_BUCKET.delete(upload.key)
    return { ok: false as const, error: `${upload.kind} upload has an invalid size.` }
  }
  const bytes = await readFirstBytes(env.CAREERS_BUCKET, upload.key)
  if (!bytes) {
    await env.CAREERS_BUCKET.delete(upload.key)
    return { ok: false as const, error: `${upload.kind} upload cannot be read.` }
  }
  const magicValidation = validateUploadMagicBytes(upload.kind, upload.fileName, bytes)
  if (!magicValidation.ok) await env.CAREERS_BUCKET.delete(upload.key)
  return magicValidation
}

function validateAnswers(roleSlug: string, body: FinalizeBody) {
  // The per-role question schema now lives in the frontend (roles vary per
  // position; the workflow is constant). The Worker no longer cross-checks
  // required question ids — it trusts the form's own required enforcement and
  // stores every answer. It still enforces the minimal identity fields it
  // needs to contact the applicant, plus explicit consent.
  if (!resolveRole(roleSlug)) return 'This role is not open for applications.'
  const requiredCandidateFields: Array<[string, string]> = [
    ['name', 'name'],
    ['email', 'email'],
    ['phone', 'phone'],
  ]
  for (const [field, label] of requiredCandidateFields) {
    if (!body.candidate?.[field]?.trim()) return `Candidate ${label} is required.`
  }
  if (!body.consentAccepted) return 'Required privacy consent was not accepted.'
  return null
}

async function signedGetLinks(env: Env, uploads: FinalizeUpload[]) {
  const r2 = getR2Config(env)
  return Promise.all(
    uploads.map(async (upload) => ({
      kind: upload.kind,
      url: await presignR2Url({
        method: 'GET',
        endpoint: r2.endpoint,
        bucket: r2.bucket,
        key: upload.key,
        accessKeyId: r2.accessKeyId,
        secretAccessKey: r2.secretAccessKey,
        expiresSeconds: PRESIGNED_GET_EXPIRES_SECONDS,
      }),
    })),
  )
}

function applicantLink(appId: string, kind: 'cv' | 'video') {
  return `${APPLY_BASE_URL}/applicants/${appId}/${kind}`
}

async function sendTelegram(env: Env, metadata: {
  appId: string
  role: string
  ref: string
  applicantName: string
  videoKey?: string
}) {
  if (!env.TELEGRAM_NOTIFY_BOT_TOKEN || !env.TELEGRAM_NOTIFY_CHAT_ID) {
    console.info('Telegram test mode: notification skipped')
    return
  }
  const text = [
    `New ${metadata.role} application · ${metadata.applicantName} · Ref ${metadata.ref}`,
    `CV link: ${applicantLink(metadata.appId, 'cv')}`,
    metadata.videoKey ? `Video link: ${applicantLink(metadata.appId, 'video')}` : 'Video: not provided (optional)',
  ].join('\n')
  // The ping is secondary: by the time it runs the application is already in
  // R2. A failure here must never reach the applicant — a 500 after a saved
  // application made people submit again and again, each retry a new ref. Log
  // Telegram's own reason (never the token, never the applicant) and move on.
  try {
    const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_NOTIFY_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TELEGRAM_NOTIFY_CHAT_ID, text, disable_web_page_preview: true }),
    })
    if (response.ok) return
    const detail = await response.json().catch(() => null) as { description?: string } | null
    console.error(`Telegram notification failed for ref ${metadata.ref}: HTTP ${response.status} ${detail?.description ?? ''}`.trim())
  } catch (error) {
    // A fetch error can echo the request URL, and the token is in the path.
    const reason = error instanceof Error ? error.message.replaceAll(env.TELEGRAM_NOTIFY_BOT_TOKEN, '[token]') : 'network error'
    console.error(`Telegram notification failed for ref ${metadata.ref}: ${reason}`)
  }
}

async function handleFinalize(request: Request, env: Env) {
  const startedAt = Date.now()
  const body = await readJson<FinalizeBody>(request)
  const appId = requireString(body.appId, 'appId')
  if (!APP_ID_RE.test(appId)) return badRequest('Invalid application ID.', env)
  const roleSlug = requireString(body.roleSlug, 'roleSlug')
  const role = resolveRole(roleSlug)
  if (!role) return badRequest('This role is not open for applications.', env)
  const answerError = validateAnswers(roleSlug, body)
  if (answerError) return badRequest(answerError, env)

  const sessionObject = await env.CAREERS_BUCKET.get(`applications/${appId}/session.json`)
  if (!sessionObject) return badRequest('Upload session is missing or expired.', env)
  const session = (await sessionObject.json()) as ApplicationSession
  if (session.roleSlug !== roleSlug) return badRequest('Upload session role does not match application role.', env)
  if (isSessionExpired(session.createdAt)) {
    await deletePrefix(env.CAREERS_BUCKET, `applications/${appId}/`)
    return badRequest('Upload session is expired. Please submit the form again.', env)
  }
  if (!hasRequiredUploads(session.uploads, role) || !Array.isArray(body.uploads) || !hasRequiredUploads(body.uploads, role)) {
    return badRequest(uploadsError(role), env)
  }

  const requestedKeys = new Set(body.uploads.map((upload) => upload.key))
  const finalUploads = session.uploads.map((upload) => ({ ...upload }))
  if (finalUploads.some((upload) => !requestedKeys.has(upload.key))) {
    return badRequest('Finalized uploads do not match the signed upload session.', env)
  }

  for (const upload of finalUploads) {
    if (!upload.key.startsWith(`applications/${appId}/`)) return badRequest('Upload key does not match application ID.', env)
    const validation = await validateStoredUpload(env, upload)
    if (!validation.ok) return badRequest(validation.error, env)
  }

  const links = await signedGetLinks(env, finalUploads)
  const resumeUpload = finalUploads.find((upload) => upload.kind === 'resume')
  const videoUrl = links.find((link) => link.kind === 'introVideo')?.url
  if (!resumeUpload || (!videoUrl && !role.videoOptional)) return badRequest(uploadsError(role), env)

  const answers = Object.fromEntries(body.answers.map((answer) => [answer.label, Array.isArray(answer.value) ? answer.value.join(', ') : answer.value]))
  const checkedAt = Date.now()
  const ref = await generateApplicationRef(env, role)
  const refAt = Date.now()
  const metadata = {
    appId,
    ref,
    role: role.title,
    roleCode: role.roleCode,
    roleSlug,
    applicantName: body.candidate.name,
    applicantDateOfBirth: body.candidate.dateOfBirth ?? null,
    applicantEmail: body.candidate.email,
    applicantPhone: body.candidate.phone,
    answers,
    cvKey: resumeUpload.key,
    videoUrl,
    videoKey: finalUploads.find((upload) => upload.kind === 'introVideo')?.key,
    createdAt: new Date().toISOString(),
    roleCloseDate: role.closingDate,
    // Retention is measured from here, never from roleCloseDate directly. A role
    // with no closing date has nothing to count from, and the cleanup cron skips
    // any application whose anchor is missing — so without this an open-ended
    // role would keep the applicant's CV and intro video forever, silently, in
    // flat contradiction of the privacy policy. For those roles the clock starts
    // the day they applied.
    retentionAnchorDate: role.closingDate ?? todayInBali(),
  }
  await env.CAREERS_BUCKET.put(`applications/${appId}/metadata.json`, JSON.stringify(metadata, null, 2), {
    httpMetadata: { contentType: 'application/json' },
  })

  const savedAt = Date.now()

  // The application is saved, so nothing below may fail the request. A marker
  // that could not be written is restored by the nightly cron.
  await Promise.all([
    writeRefMarker(env, ref).catch((error) => console.warn(`Reference marker not written for ref ${ref}:`, error)),
    sendTelegram(env, metadata),
  ])
  console.info(`Finalize timing for ref ${ref}: checks ${checkedAt - startedAt}ms, reference ${refAt - checkedAt}ms, save ${savedAt - refAt}ms, notify ${Date.now() - savedAt}ms`)
  return json({ ok: true, appId, ref }, {}, env)
}

type ApplicantMetadata = {
  appId: string
  cvKey?: string
  videoKey?: string
  videoUrl?: string
}

function safeDownloadName(key: string) {
  const name = key.split('/').pop() || 'file'
  return name.replace(/["\\\r\n]/g, '_')
}

function resolveVideoKey(metadata: ApplicantMetadata, appId: string) {
  if (typeof metadata.videoKey === 'string' && metadata.videoKey.startsWith(`applications/${appId}/`)) return metadata.videoKey
  if (typeof metadata.videoUrl === 'string') {
    const match = metadata.videoUrl.match(new RegExp(`applications/${appId}/[^?]+`))
    if (match) return decodeURIComponent(match[0])
  }
  return ''
}

function privateFileHeaders(contentType?: string) {
  const headers = new Headers({
    ...SECURITY_HEADERS,
    'Cache-Control': 'private, no-store',
    'X-Robots-Tag': 'noindex',
  })
  if (contentType) headers.set('Content-Type', contentType)
  return headers
}

function parseRangeHeader(rangeHeader: string | null, size: number) {
  if (!rangeHeader) return null
  const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/)
  if (!match) return { invalid: true as const }
  let start: number
  let end: number
  if (match[1] === '' && match[2] === '') return { invalid: true as const }
  if (match[1] === '') {
    const suffix = Number(match[2])
    if (!Number.isInteger(suffix) || suffix <= 0) return { invalid: true as const }
    start = Math.max(size - suffix, 0)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] === '' ? size - 1 : Number(match[2])
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= size) return { invalid: true as const }
  return { invalid: false as const, start, end: Math.min(end, size - 1) }
}

async function handleApplicantFile(request: Request, env: Env, appId: string, kind: 'cv' | 'video') {
  if (!APP_ID_RE.test(appId)) return badRequest('Invalid application ID.', env)
  const metadataObject = await env.CAREERS_BUCKET.get(`applications/${appId}/metadata.json`)
  if (!metadataObject) return json({ error: 'Application not found.' }, { status: 404 }, env)
  const metadata = (await metadataObject.json()) as ApplicantMetadata
  const key = kind === 'cv' ? metadata.cvKey : resolveVideoKey(metadata, appId)
  if (!key || !key.startsWith(`applications/${appId}/`)) return json({ error: 'File not found.' }, { status: 404 }, env)
  const head = await env.CAREERS_BUCKET.head(key)
  if (!head) return json({ error: 'File not found.' }, { status: 404 }, env)
  const contentType = head.httpMetadata?.contentType || (kind === 'video' ? 'video/mp4' : 'application/octet-stream')

  if (kind === 'video') {
    const range = parseRangeHeader(request.headers.get('Range'), head.size)
    if (range?.invalid) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${head.size}`, ...corsHeaders(env) } })
    }
    const headers = privateFileHeaders(contentType)
    headers.set('Content-Disposition', 'inline')
    headers.set('Accept-Ranges', 'bytes')
    if (range && !range.invalid) {
      const object = await env.CAREERS_BUCKET.get(key, { range: { offset: range.start, length: range.end - range.start + 1 } })
      if (!object?.body) return json({ error: 'File not found.' }, { status: 404 }, env)
      headers.set('Content-Range', `bytes ${range.start}-${range.end}/${head.size}`)
      headers.set('Content-Length', String(range.end - range.start + 1))
      return new Response(object.body, { status: 206, headers })
    }
    const object = await env.CAREERS_BUCKET.get(key)
    if (!object?.body) return json({ error: 'File not found.' }, { status: 404 }, env)
    headers.set('Content-Length', String(head.size))
    return new Response(object.body, { status: 200, headers })
  }

  const object = await env.CAREERS_BUCKET.get(key)
  if (!object?.body) return json({ error: 'File not found.' }, { status: 404 }, env)
  const headers = privateFileHeaders(contentType)
  headers.set('Content-Disposition', `attachment; filename="${safeDownloadName(key)}"`)
  headers.set('Content-Length', String(head.size))
  return new Response(object.body, { status: 200, headers })
}

async function deletePrefix(bucket: R2Bucket, prefix: string) {
  let cursor: string | undefined
  do {
    const listed = await bucket.list({ prefix, cursor })
    if (listed.objects.length) await bucket.delete(listed.objects.map((object) => object.key))
    cursor = listed.truncated ? listed.cursor : undefined
  } while (cursor)
}

// Makes the markers match the references still on file: adds the missing ones
// (applications from before markers existed, or a failed write) and removes
// those whose application is gone, so no reference outlives its data.
async function reconcileRefMarkers(env: Env, activeRefs: Set<string>) {
  const missing = new Set(activeRefs)
  const orphaned: string[] = []
  let cursor: string | undefined
  do {
    const listed = await env.CAREERS_BUCKET.list({ prefix: REF_MARKER_PREFIX, cursor })
    for (const object of listed.objects) {
      if (!missing.delete(object.key.slice(REF_MARKER_PREFIX.length))) orphaned.push(object.key)
    }
    cursor = listed.truncated ? listed.cursor : undefined
  } while (cursor)
  // R2 deletes at most 1000 keys per call.
  for (let i = 0; i < orphaned.length; i += 1000) await env.CAREERS_BUCKET.delete(orphaned.slice(i, i + 1000))
  for (const ref of missing) await writeRefMarker(env, ref)
}

async function cleanupExpiredApplications(env: Env, now = new Date()) {
  const activeRefs = new Set<string>()
  let cursor: string | undefined
  let deleted = 0
  do {
    const listed = await env.CAREERS_BUCKET.list({ prefix: 'applications/', cursor })
    const metadataJsons = listed.objects.filter((object) => object.key.endsWith('/metadata.json'))
    const sessionJsons = listed.objects.filter((object) => object.key.endsWith('/session.json'))

    for (const object of metadataJsons) {
      const metadataObject = await env.CAREERS_BUCKET.get(object.key)
      if (!metadataObject) continue
      const metadata = (await metadataObject.json()) as { ref?: string; roleCloseDate?: string; retentionAnchorDate?: string }
      const prefix = object.key.slice(0, object.key.length - 'metadata.json'.length)
      // Applications stored before retentionAnchorDate existed only have
      // roleCloseDate, and every one of those came from a role that had a date.
      const anchor = metadata.retentionAnchorDate || metadata.roleCloseDate
      if (anchor && isApplicationExpired(anchor, now)) {
        await deletePrefix(env.CAREERS_BUCKET, prefix)
        deleted += 1
      } else if (metadata.ref) {
        activeRefs.add(metadata.ref)
      }
    }

    for (const object of sessionJsons) {
      const prefix = object.key.slice(0, object.key.length - 'session.json'.length)
      const hasMetadata = metadataJsons.some((metadata) => metadata.key.startsWith(prefix))
      if (hasMetadata) continue
      const sessionObject = await env.CAREERS_BUCKET.get(object.key)
      if (!sessionObject) continue
      const session = (await sessionObject.json()) as { createdAt?: string }
      if (!session.createdAt || isSessionExpired(session.createdAt, now)) {
        await deletePrefix(env.CAREERS_BUCKET, prefix)
        deleted += 1
      }
    }

    cursor = listed.truncated ? listed.cursor : undefined
  } while (cursor)
  await reconcileRefMarkers(env, activeRefs)
  return deleted
}

async function handleAdminDelete(request: Request, env: Env) {
  if (!env.ADMIN_DELETE_TOKEN || request.headers.get('Authorization') !== `Bearer ${env.ADMIN_DELETE_TOKEN}`) {
    return badRequest('Unauthorized.', env, 401)
  }
  const body = await readJson<{ appId: string }>(request)
  const appId = requireString(body.appId, 'appId')
  if (!APP_ID_RE.test(appId)) return badRequest('Invalid application ID.', env)
  const metadataObject = await env.CAREERS_BUCKET.get(`applications/${appId}/metadata.json`)
  const ref = metadataObject ? ((await metadataObject.json()) as { ref?: string }).ref : undefined
  await deletePrefix(env.CAREERS_BUCKET, `applications/${appId}/`)
  if (ref) await env.CAREERS_BUCKET.delete(refMarkerKey(ref))
  return json({ ok: true, appId }, {}, env)
}

export default {
  async fetch(request: Request, env: Env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(env) })
    const url = new URL(request.url)
    try {
      if (request.method === 'GET' && url.pathname === '/health') return json({ ok: true }, {}, env)
      if (request.method === 'GET') {
        const match = url.pathname.match(/^\/applicants\/([^/]+)\/(cv|video)$/)
        if (match) return await handleApplicantFile(request, env, match[1], match[2] as 'cv' | 'video')
      }
      if (request.method === 'POST' && url.pathname === '/uploads/presign') return await handlePresign(request, env)
      if (request.method === 'POST' && url.pathname === '/applications') return await handleFinalize(request, env)
      if (request.method === 'POST' && url.pathname === '/admin/delete-application') return await handleAdminDelete(request, env)
      return json({ error: 'Not found.' }, { status: 404 }, env)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unexpected intake bridge error.'
      return json({ error: message }, { status: 500 }, env)
    }
  },
  async scheduled(_event: ScheduledEvent, env: Env) {
    await cleanupExpiredApplications(env)
  },
}

export { cleanupExpiredApplications }
