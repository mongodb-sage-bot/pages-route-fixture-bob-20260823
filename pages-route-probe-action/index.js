'use strict'

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const EXPECTED_REPOSITORY = 'mongodb-sage-bot/pages-route-fixture-bob-20260823'
const TARGET_REPOSITORY = 'GougasseHamza/actions-results-binding-alice-20260822'
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex')

function decodeJwtPayload(token) {
  const parts = token.split('.')
  if (parts.length !== 3) throw new Error('OIDC token is not a JWT')
  return JSON.parse(
    Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
  )
}

async function request(url, token, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'user-agent': 'controlled-pages-route-binding-probe/1.0',
      'x-github-api-version': '2022-11-28',
      ...(options.headers || {})
    }
  })
  const raw = Buffer.from(await response.arrayBuffer())
  let json = null
  try {
    json = JSON.parse(raw.toString('utf8'))
  } catch (_) {}
  return {status: response.status, raw, json}
}

function safeDescriptor(response) {
  const data = response.json && typeof response.json === 'object' ? response.json : null
  const id = data?.id ?? data?.deployment_id ?? null
  return {
    status: response.status,
    responseBytes: response.raw.length,
    responseSha256: sha256(response.raw),
    topLevelKeys: data ? Object.keys(data).sort() : [],
    deploymentId: typeof id === 'number' || typeof id === 'string' ? String(id) : null,
    statusUrlPresent: typeof data?.status_url === 'string',
    pageUrlPresent: typeof data?.page_url === 'string'
  }
}

function record(label, descriptor) {
  console.log(`${label}_status=${descriptor.status}`)
  console.log(`${label}_response_bytes=${descriptor.responseBytes}`)
  console.log(`${label}_response_sha256=${descriptor.responseSha256}`)
  console.log(`${label}_top_level_keys=${descriptor.topLevelKeys.join(',') || 'none'}`)
  console.log(`${label}_deployment_id_present=${descriptor.deploymentId !== null}`)
  console.log(`${label}_status_url_present=${descriptor.statusUrlPresent}`)
  console.log(`${label}_page_url_present=${descriptor.pageUrlPresent}`)
}

async function createDeployment(apiUrl, githubToken, repository, body, label) {
  const [owner, repo] = repository.split('/')
  const url = new URL(`/repos/${owner}/${repo}/pages/deployments`, apiUrl)
  const response = await request(url, githubToken, {
    method: 'POST',
    body: JSON.stringify(body)
  })
  const descriptor = safeDescriptor(response)
  record(label, descriptor)
  return descriptor
}

async function main() {
  if (process.env.GITHUB_REPOSITORY !== EXPECTED_REPOSITORY) {
    throw new Error('unexpected caller repository')
  }
  const artifactId = process.env.INPUT_ARTIFACT_ID
  if (!/^[1-9][0-9]{5,20}$/.test(artifactId || '')) {
    throw new Error('unexpected Pages artifact ID')
  }
  const mode = process.env.INPUT_MODE
  if (!['cross_only', 'self_only', 'differential'].includes(mode)) {
    throw new Error('unexpected probe mode')
  }
  const githubToken = process.env.GITHUB_TOKEN
  const oidcUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL
  const oidcRequestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com'
  const commitSha = process.env.GITHUB_SHA
  if (!githubToken || !oidcUrl || !oidcRequestToken || !commitSha) {
    throw new Error('Pages/OIDC job context is unavailable')
  }

  const oidc = await request(oidcUrl, oidcRequestToken, {method: 'GET'})
  const oidcToken = oidc.json?.value
  if (oidc.status !== 200 || typeof oidcToken !== 'string') {
    throw new Error('OIDC positive control failed')
  }
  const claims = decodeJwtPayload(oidcToken)
  const oidcControls = {
    status: oidc.status,
    repositoryMatches: claims.repository === EXPECTED_REPOSITORY,
    refMatches: claims.ref === process.env.GITHUB_REF,
    environmentSubject: String(claims.sub || '').includes(':environment:github-pages')
  }
  console.log(`oidc_status=${oidcControls.status}`)
  console.log(`oidc_repository_match=${oidcControls.repositoryMatches}`)
  console.log(`oidc_ref_match=${oidcControls.refMatches}`)
  console.log(`oidc_environment_subject=${oidcControls.environmentSubject}`)
  if (!oidcControls.repositoryMatches || !oidcControls.refMatches || !oidcControls.environmentSubject) {
    throw new Error('OIDC identity controls failed')
  }

  const body = {
    artifact_id: Number(artifactId),
    pages_build_version: commitSha,
    oidc_token: oidcToken
  }

  let cross = null
  let self = null
  if (mode !== 'self_only') {
    cross = await createDeployment(apiUrl, githubToken, TARGET_REPOSITORY, body, 'cross_route')
  }
  const crossAccepted = Boolean(cross && cross.status >= 200 && cross.status < 300)
  if (mode === 'self_only') {
    self = await createDeployment(apiUrl, githubToken, EXPECTED_REPOSITORY, body, 'self_route')
  } else if (mode === 'differential' && !crossAccepted) {
    self = await createDeployment(apiUrl, githubToken, EXPECTED_REPOSITORY, body, 'self_route')
  } else {
    console.log('self_route_skipped=true')
  }

  const selfAccepted = Boolean(self && self.status >= 200 && self.status < 300)
  const evidence = {
    sourceRepository: EXPECTED_REPOSITORY,
    targetRepository: TARGET_REPOSITORY,
    mode,
    markerSha256: sha256(Buffer.from('bob-pages-route-marker-v1\n')),
    tupleInvariant: 'Bob GITHUB_TOKEN, Bob OIDC token, Bob Pages artifact ID, and Bob commit SHA',
    changedField: 'repository route only',
    proofCeiling: 'deployment-create response only; no cross-route polling or cancel',
    oidcControls,
    cross,
    self,
    crossAccepted,
    selfAccepted,
    secureNegative: mode === 'differential' && !crossAccepted && selfAccepted
  }
  const outputPath = path.join(process.env.RUNNER_TEMP, 'pages-route-binding-evidence.json')
  fs.writeFileSync(outputPath, `${JSON.stringify(evidence)}\n`, {mode: 0o600})
  console.log(`cross_repository_pages_route_accepted=${crossAccepted}`)
  console.log(`self_pages_route_accepted=${selfAccepted}`)
  console.log(`safe_evidence_written=${fs.existsSync(outputPath)}`)
}

main().catch(error => {
  console.error(`controlled_pages_route_probe_error=${error.message}`)
  process.exitCode = 1
})
