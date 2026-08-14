/**
 * dsh-plugin-auditor — DSH 插件审核器（Host 半）。
 *
 * 契约：@deepseek-ai/dsh-tools 的 defineTool（官方 cookbook：adding-a-tool）。
 * 功能：审核 profile 的插件组合兼容性，在新插件加入前预测会不会导致启动崩溃。
 * 数据：只读 profile 目录（package.json / cordis.patch.yml / node_modules 下的各插件包），
 *       从不执行任何被审核插件的代码。
 *
 * 检查项：
 *   1. 工具名重复注册（如两个记忆插件都注册 memory_forget → 启动失败）
 *   2. entry id 冲突（多个 bundle 的 cordis.patch.yml 挂载同一 id）
 *   3. peer 版本不匹配（插件要求的 @deepseek-ai/* 与已装版本不符）
 *   4. 记忆插件唯一性（多个记忆插件同时启用会互相踩工具）
 *   5. 渠道插件凭据（telegram/lark/im 等已启用但可能缺 token/app id）
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'

const DEFAULT_PROFILE = '~/.dsh/profiles/web'

/** 展开 ~ 为用户主目录（Windows: USERPROFILE）。 */
function expandHome(path) {
  if (typeof path !== 'string') return path
  if (path === '~') return process.env.USERPROFILE || process.env.HOME || path
  if (path.startsWith('~/') || path.startsWith('~\\')) {
    const home = process.env.USERPROFILE || process.env.HOME || ''
    return home ? join(home, path.slice(2)) : path
  }
  return path
}

/** 安全读文件；缺失/读取失败返回 null。 */
async function readTextSafe(path) {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

/** 安全读 JSON；缺失/解析失败返回 null。 */
async function readJsonSafe(path) {
  const text = await readTextSafe(path)
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * 候选包目录：profile/node_modules/<pkg> 与 profile/../node_modules/<pkg>（hoisted 两种布局）。
 */
function pkgRelPaths(profileDir, pkgName) {
  const rel = pkgName.startsWith('@') ? pkgName.replace('/', '\\') : pkgName
  return [join(profileDir, 'node_modules', rel), join(profileDir, '..', 'node_modules', rel)]
}

async function findPackage(profileDir, pkgName) {
  for (const dir of pkgRelPaths(profileDir, pkgName)) {
    const manifest = await readJsonSafe(join(dir, 'package.json'))
    if (manifest !== null) return { dir, manifest }
  }
  return null
}

/**
 * 迷你 YAML 提取：cordis.patch.yml 结构简单（- insert: - id: ... / disabled: true），
 * 用行级正则足够；不引入 YAML 依赖。
 */
function extractPatchEntries(yaml) {
  const ids = []
  const disabled = new Set()
  if (typeof yaml !== 'string') return { ids, disabled }
  const lines = yaml.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*-\s+id:\s*['"]?([\w@./-]+)['"]?\s*$/.exec(lines[i])
    if (!m) continue
    const id = m[1]
    let isDisabled = false
    for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
      const dm = /^\s*disabled:\s*(true|false)\s*$/.exec(lines[j])
      if (dm) {
        isDisabled = dm[1] === 'true'
        break
      }
      if (/^\s*-\s+/.test(lines[j]) || /^\s*\S/.test(lines[j])) break
    }
    ids.push(id)
    if (isDisabled) disabled.add(id)
  }
  return { ids, disabled }
}

/** 源码工具名提取（启发式）：defineTool/register/handle 的 name 字段 + 兜底短名。 */
function extractToolNames(code) {
  const names = new Set()
  if (typeof code !== 'string') return names
  const patterns = [
    /defineTool\(\s*\{[\s\S]*?name:\s*['"]([^'"]+)['"]/g,
    /register\(\s*\{[\s\S]*?name:\s*['"]([^'"]+)['"]/g,
    /handle\(\s*['"]([^'"]+)['"]/g,
  ]
  for (const re of patterns) {
    let m
    while ((m = re.exec(code)) !== null) names.add(m[1])
  }
  const re2 = /name:\s*['"]([a-z][a-z0-9_-]{2,40})['"]/g
  let m2
  while ((m2 = re2.exec(code)) !== null) {
    const v = m2[1]
    if (!/^(dsh|deepseek|plugin)/.test(v)) names.add(v)
  }
  return names
}

/** 迷你 semver 范围判断：peer 范围是否覆盖已装版本。无法解析时保守放行。 */
function peerCovers(range, installed) {
  if (!range || range === '*') return true
  if (!installed) return false
  const iv = String(installed)
  if (range === iv) return true
  const m = /^[\^~]?(\d+)\.(\d+)(?:\.(\d+))?/.exec(range)
  const im = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(iv)
  if (!m || !im) return true
  const major = Number(m[1]); const imajor = Number(im[1])
  if (major !== imajor) return false
  const minor = Number(m[2] ?? 0); const iminor = Number(im[2] ?? 0)
  if (range.startsWith('^')) return iminor >= minor
  if (range.startsWith('~')) return iminor === minor
  return true
}

/** 名称 → 规则分类。 */
function classify(name) {
  const n = String(name).toLowerCase()
  if (/memory|mneme|mnemon|vault|recall|memoria|memento/.test(n)) return 'memory'
  if (/telegram|bot|lark|feishu|wechat|wecom|im-bridge|qq|slack|discord|im_bridge/.test(n)) return 'channel'
  if (/search|browser|web/.test(n)) return 'web'
  if (/tool|kit|util/.test(n)) return 'tool'
  return 'other'
}

/** 审核主逻辑：扫描 profile 的 bundles 组合。 */
async function auditProfile(profileDir) {
  const report = { ok: true, level: 'PASS', profile: {}, checks: [], plugins: [] }

  const manifest = await readJsonSafe(join(profileDir, 'package.json'))
  if (manifest === null) {
    report.ok = false
    report.level = 'FAIL'
    report.checks.push({ severity: 'fail', message: `找不到 profile 的 package.json：${profileDir}` })
    return report
  }
  const bundles = Array.isArray(manifest.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
  const deps = manifest.dependencies ?? {}
  report.profile = { dir: profileDir, bundles, depCount: Object.keys(deps).length }

  const patchYaml = await readTextSafe(join(profileDir, 'cordis.patch.yml'))
  const patch = extractPatchEntries(patchYaml ?? '')
  const userDisabled = patch.disabled

  const allEntryIds = new Map()
  const allToolNames = new Map()
  const memoryPlugins = []
  const channelPlugins = []

  for (const bundle of bundles) {
    if (bundle === '@deepseek-ai/dsh-base' || bundle === '@deepseek-ai/dsh-web-app') continue
    const pkg = await findPackage(profileDir, bundle)
    const entry = {
      name: bundle,
      version: null,
      isBundle: true,
      entryIds: [],
      toolNames: [],
      peerIssues: [],
      disabled: userDisabled.has(bundle) || userDisabled.has(bundle.split('/').pop()),
      notes: [],
    }
    if (pkg === null) {
      entry.notes.push('未在 node_modules 找到该包')
      report.checks.push({ severity: 'fail', message: `bundle ${bundle} 未安装到 node_modules` })
      report.plugins.push(entry)
      continue
    }
    entry.version = pkg.manifest.version ?? null

    const ownPatch = extractPatchEntries(await readTextSafe(join(pkg.dir, 'cordis.patch.yml')) ?? '')
    entry.entryIds = ownPatch.ids
    for (const id of ownPatch.ids) {
      if (!allEntryIds.has(id)) allEntryIds.set(id, [])
      allEntryIds.get(id).push(bundle)
    }

    const peers = pkg.manifest.peerDependencies ?? {}
    for (const [peer, range] of Object.entries(peers)) {
      if (!peer.startsWith('@deepseek-ai/')) continue
      const peerPkg = await findPackage(profileDir, peer)
      const installed = peerPkg?.manifest?.version
      if (installed && !peerCovers(range, installed)) {
        entry.peerIssues.push(`${peer} 要求 ${range}，已装 ${installed}`)
      }
    }

    const main = pkg.manifest.main ?? 'lib/index.js'
    const code = await readTextSafe(join(pkg.dir, main))
    if (code !== null) {
      for (const t of extractToolNames(code)) {
        entry.toolNames.push(t)
        if (!allToolNames.has(t)) allToolNames.set(t, [])
        allToolNames.get(t).push(bundle)
      }
    } else {
      entry.notes.push(`未读取到主入口源码（${main}）`)
    }

    const kind = classify(bundle)
    if (kind === 'memory') memoryPlugins.push(bundle)
    if (kind === 'channel') channelPlugins.push(bundle)

    report.plugins.push(entry)
  }

  // 冲突聚合
  for (const [id, owners] of allEntryIds) {
    if (owners.length > 1) {
      report.checks.push({ severity: 'fail', message: `entry id 冲突：${id} 被 ${owners.join(', ')} 同时挂载` })
    }
  }
  for (const [tool, owners] of allToolNames) {
    if (owners.length > 1) {
      report.checks.push({ severity: 'fail', message: `工具名重复注册：${tool} 由 ${owners.join(', ')} 重复提供（可能启动失败）` })
    }
  }

  // 记忆插件唯一性
  const enabledMemory = memoryPlugins.filter((p) => !(userDisabled.has(p) || userDisabled.has(p.split('/').pop())))
  if (enabledMemory.length > 1) {
    report.checks.push({ severity: 'fail', message: `多个记忆插件同时启用：${enabledMemory.join(', ')}（互相重复注册记忆工具，保留一个即可）` })
  } else if (enabledMemory.length === 1) {
    report.checks.push({ severity: 'ok', message: `记忆插件唯一：${enabledMemory[0]}` })
  }

  // 渠道插件凭据提醒
  for (const p of channelPlugins) {
    const short = p.split('/').pop()
    if (userDisabled.has(p) || userDisabled.has(short)) {
      report.checks.push({ severity: 'ok', message: `渠道插件 ${p} 已被禁用，不参与加载` })
    } else {
      report.checks.push({ severity: 'warn', message: `渠道插件 ${p} 已启用但可能缺少 token/app id 等凭据（如未配置，建议在 cordis.patch.yml 中禁用）` })
    }
  }

  let fails = 0
  let warns = 0
  for (const c of report.checks) {
    if (c.severity === 'fail') fails++
    if (c.severity === 'warn') warns++
  }
  report.level = fails > 0 ? 'FAIL' : (warns > 0 ? 'WARN' : 'PASS')
  report.ok = fails === 0
  return report
}

function apply(ctx, config) {
  const profileDir = expandHome(config.profileDir ?? DEFAULT_PROFILE)

  ctx.tools.register(defineTool({
    name: 'audit_plugins',
    description: '审核 DSH profile 的插件组合兼容性：扫描重复工具注册、entry id 冲突、peer 版本不匹配、记忆插件唯一性、渠道插件凭据，输出风险报告。装新插件前调用，判断会不会炸。',
    parameters: {
      profileDir: {
        type: 'string',
        description: 'profile 目录，默认 ~/.dsh/profiles/web',
      },
      newPlugins: {
        type: 'array',
        items: { type: 'string' },
        description: '可选：拟新增插件的包名/仓库名列表（仅做名称级冲突预判，不联网）',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          level: { type: 'string' },
          profile: { type: 'object', additionalProperties: true },
          checks: { type: 'array', items: { type: 'object', additionalProperties: true } },
          plugins: { type: 'array', items: { type: 'object', additionalProperties: true } },
          newPreview: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (args, value) => {
        const lines = []
        lines.push(`审核结果: ${value.level ?? '?'}`)
        lines.push(`profile: ${value.profile?.dir ?? ''}`)
        lines.push('')
        lines.push('--- 检查项 ---')
        for (const c of value.checks ?? []) {
          const tag = c.severity === 'fail' ? 'X' : (c.severity === 'warn' ? '!' : 'OK')
          lines.push(`${tag} ${c.message}`)
        }
        if ((value.newPreview ?? []).length > 0) {
          lines.push('')
          lines.push('--- 新插件预判 ---')
          for (const n of value.newPreview) {
            lines.push(`${n.risk === 'fail' ? 'X ' : (n.risk === 'warn' ? '! ' : 'OK ')}${n.name}: ${n.reason}`)
          }
        }
        lines.push('')
        lines.push(`结论: ${value.ok ? '可以放心用' : '有风险，先处理再装'}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const dir = expandHome(args.profileDir ?? profileDir)
      const report = await auditProfile(dir)

      const newPreview = []
      for (const spec of args.newPlugins ?? []) {
        const kind = classify(spec)
        if (kind === 'memory') {
          const enabledMemory = (report.plugins ?? []).filter((p) => !p.disabled && /memory|mneme|mnemon|vault|recall/.test(p.name))
          if (enabledMemory.length > 0) {
            newPreview.push({ name: spec, risk: 'fail', reason: `已有记忆插件 ${enabledMemory.map((p) => p.name).join(',')}，再装会重复注册记忆工具` })
          } else {
            newPreview.push({ name: spec, risk: 'ok', reason: '当前无记忆插件，可安全添加' })
          }
        } else if (kind === 'channel') {
          newPreview.push({ name: spec, risk: 'warn', reason: '渠道插件需要配置 token/app id，装完记得配凭据或暂时禁用' })
        } else {
          newPreview.push({ name: spec, risk: 'ok', reason: '未命中已知冲突规则' })
        }
      }
      report.newPreview = newPreview
      return report
    },
  }))
}

export { apply }
