/** @file Express backend for MongoDB-backed media library and auth. */

const express = require('express')
const cors = require('cors')
const multer = require('multer')
const fs = require('fs')
const fsp = require('fs/promises')
const path = require('path')
const mongoose = require('mongoose')
const sharp = require('sharp')
const {
  createHash,
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} = require('crypto')

const ROOT_DIR = path.resolve(__dirname, '..')
const MEDIA_STORAGE_DIR = path.join(ROOT_DIR, 'media-storage')
const VIDEO_STORAGE_DIR = path.join(MEDIA_STORAGE_DIR, 'videos')
const IMAGE_STORAGE_DIR = path.join(MEDIA_STORAGE_DIR, 'images')
const THUMBNAIL_STORAGE_DIR = path.join(IMAGE_STORAGE_DIR, '.thumbnails')
const CLIENT_BUILD_DIR = path.join(ROOT_DIR, 'dist')

const PORT = Number.parseInt(process.env.PORT || '2486', 10)
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/media-library'
const ADMIN_LOGIN = 'admin'
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD

const app = express()

app.use(cors())
app.use(express.json())

const userSchema = new mongoose.Schema(
  {
    uuid: { type: String, required: true, unique: true, index: true },
    login: { type: String, required: true, unique: true, index: true },
    name: { type: String, required: true },
    passwordHash: { type: String, required: true },
    isAdmin: { type: Boolean, default: false },
    whitelisted: { type: Boolean, default: false },
    favorites: { type: [String], default: [] },
  },
  {
    timestamps: true,
    versionKey: false,
    collection: 'accounts',
  },
)

const mediaSchema = new mongoose.Schema(
  {
    uuid: { type: String, required: true, unique: true, index: true },
    title: { type: String, required: true },
    type: { type: String, enum: ['video', 'image'], required: true },
    extension: { type: String, required: true },
    categories: { type: [String], default: [] },
    albumUuid: { type: String, default: null, index: true },
    isPublic: { type: Boolean, default: true, index: true },
    authorUuid: { type: String, required: true, index: true },
    fileModifiedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    versionKey: false,
    collection: 'media_items',
  },
)

const albumSchema = new mongoose.Schema(
  {
    uuid: { type: String, required: true, unique: true, index: true },
    title: { type: String, required: true },
    authorUuid: { type: String, required: true, index: true },
  },
  {
    timestamps: true,
    versionKey: false,
    collection: 'media_albums',
  },
)

const sessionSchema = new mongoose.Schema(
  {
    tokenHash: { type: String, required: true, unique: true },
    userUuid: { type: String, required: true, index: true },
    expiresAt: { type: Date, required: true, expires: 0 },
  },
  {
    versionKey: false,
    collection: 'sessions',
  },
)

/** @type {import('mongoose').Model<any>} */
const User = mongoose.model('User', userSchema)
/** @type {import('mongoose').Model<any>} */
const Media = mongoose.model('Media', mediaSchema)
/** @type {import('mongoose').Model<any>} */
const Album = mongoose.model('Album', albumSchema)
/** @type {import('mongoose').Model<any>} */
const Session = mongoose.model('Session', sessionSchema)
const thumbnailJobs = new Map()
const thumbnailQueue = []
let activeThumbnailJobs = 0

function ensureDir(dirPath) {
  return fsp.mkdir(dirPath, { recursive: true })
}

function isValidLogin(login) {
  return typeof login === 'string' && /^[a-zA-Z0-9_-]{3,64}$/.test(login)
}

function normalizeDisplayName(name, login) {
  const candidate = typeof name === 'string' ? name.trim() : ''
  return candidate || login
}

function normalizeTitle(title) {
  if (typeof title !== 'string') return null
  const trimmed = title.trim()
  if (!trimmed) return null
  return trimmed.slice(0, 200)
}

function normalizeCategory(category) {
  if (typeof category !== 'string') return null
  const trimmed = category.trim().toLowerCase().replace(/\s+/g, ' ')
  if (!trimmed) return null
  return trimmed.slice(0, 64)
}

function parseCategories(input) {
  let parsedInput = input
  if (typeof input === 'string' && input.trim().startsWith('[')) {
    try {
      parsedInput = JSON.parse(input)
    } catch {
      parsedInput = input
    }
  }

  const rawValues = Array.isArray(parsedInput)
    ? parsedInput
    : typeof parsedInput === 'string'
      ? parsedInput
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : []

  return Array.from(new Set(rawValues.map(normalizeCategory).filter(Boolean)))
}

function parseBoolean(value, fallback = false) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    if (value === 'true') return true
    if (value === 'false') return false
  }
  return fallback
}

function getExtensionFromName(fileName) {
  const ext = path.extname(fileName || '').replace('.', '').toLowerCase()
  return ext || null
}

function detectMediaType(file) {
  const ext = getExtensionFromName(file?.originalname || '')
  if (!ext) return null

  if (VIDEO_EXTENSIONS.has(ext)) return 'video'
  if (IMAGE_EXTENSIONS.has(ext)) return 'image'
  return null
}

const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'avi', 'mkv', 'm4v'])
const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'svg', 'heic', 'heif'])

function getStorageDir(type) {
  return type === 'image' ? IMAGE_STORAGE_DIR : VIDEO_STORAGE_DIR
}

function getMediaFilePath(media) {
  return path.join(getStorageDir(media.type), `${media.uuid}.${media.extension}`)
}

function getThumbnailFilePath(media) {
  return path.join(THUMBNAIL_STORAGE_DIR, `${media.uuid}.webp`)
}

async function removeMediaFiles(media) {
  await Promise.all([
    fsp.unlink(getMediaFilePath(media)).catch(() => {}),
    media.type === 'image' ? fsp.unlink(getThumbnailFilePath(media)).catch(() => {}) : Promise.resolve(),
  ])
}

async function ensureThumbnail(media, sourcePath) {
  const thumbnailPath = getThumbnailFilePath(media)
  if (fs.existsSync(thumbnailPath)) return thumbnailPath
  if (!thumbnailJobs.has(media.uuid)) {
    const job = enqueueThumbnail(async () => {
      if (fs.existsSync(thumbnailPath)) return
      await ensureDir(THUMBNAIL_STORAGE_DIR)
      const temporaryPath = `${thumbnailPath}.${randomUUID()}.tmp`
      try {
        await sharp(sourcePath, { limitInputPixels: 100_000_000 })
          .rotate()
          .resize({ width: 480, height: 320, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 72, effort: 4 })
          .toFile(temporaryPath)
        await fsp.rename(temporaryPath, thumbnailPath)
      } catch (error) {
        await fsp.unlink(temporaryPath).catch(() => {})
        throw error
      }
    })()
    thumbnailJobs.set(media.uuid, job)
    job.finally(() => thumbnailJobs.delete(media.uuid)).catch(() => {})
  }
  await thumbnailJobs.get(media.uuid)
  return thumbnailPath
}

async function enqueueThumbnail(task) {
  if (activeThumbnailJobs >= 2) await new Promise((resolve) => thumbnailQueue.push(resolve))
  activeThumbnailJobs += 1
  try {
    return await task()
  } finally {
    activeThumbnailJobs -= 1
    thumbnailQueue.shift()?.()
  }
}

function hashPassword(password) {
  const salt = randomBytes(16).toString('hex')
  const hash = scryptSync(password, salt, 64).toString('hex')
  return `${salt}:${hash}`
}

function verifyPassword(password, storedHash) {
  const [salt, hash] = String(storedHash || '').split(':')
  if (!salt || !hash) return false

  const candidate = scryptSync(password, salt, 64)
  const expected = Buffer.from(hash, 'hex')
  if (candidate.length !== expected.length) return false
  return timingSafeEqual(candidate, expected)
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex')
}

async function createAuthToken(user) {
  const token = randomBytes(32).toString('base64url')
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
  await Session.create({ tokenHash: hashToken(token), userUuid: user.uuid, expiresAt })
  return token
}

function readBearerToken(req) {
  const header = req.headers.authorization || ''
  if (header.startsWith('Bearer ')) {
    return header.slice('Bearer '.length).trim() || null
  }

  const cookieHeader = req.headers.cookie || ''
  const sessionCookie = cookieHeader
    .split(';')
    .map((cookie) => cookie.trim())
    .find((cookie) => cookie.startsWith('media_session='))

  return sessionCookie ? decodeURIComponent(sessionCookie.slice('media_session='.length)) : null
}

function setSessionCookie(req, res, token) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''
  res.setHeader(
    'Set-Cookie',
    `media_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure}`,
  )
}

function clearSessionCookie(req, res) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''
  res.setHeader('Set-Cookie', `media_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`)
}

function toSafeUser(userDoc) {
  if (!userDoc) return null
  return {
    uuid: userDoc.uuid,
    login: userDoc.login,
    name: userDoc.name,
    isAdmin: Boolean(userDoc.isAdmin),
    whitelisted: Boolean(userDoc.whitelisted),
    createdAt: userDoc.createdAt,
    updatedAt: userDoc.updatedAt,
  }
}

function canViewMedia(mediaDoc, viewer) {
  if (mediaDoc.isPublic) return true
  if (!viewer) return false
  if (viewer.isAdmin) return true
  if (mediaDoc.type === 'video' && viewer.whitelisted) return true
  return viewer.uuid === mediaDoc.authorUuid
}

function canEditMedia(mediaDoc, viewer) {
  if (!viewer) return false
  if (viewer.isAdmin) return true
  return viewer.uuid === mediaDoc.authorUuid
}

async function getCurrentUser(req) {
  const token = readBearerToken(req)
  if (!token) return null

  const session = await Session.findOne({ tokenHash: hashToken(token), expiresAt: { $gt: new Date() } })
    .lean()
    .exec()
  if (!session) return null
  return User.findOne({ uuid: session.userUuid }).exec()
}

async function attachCurrentUser(req, res, next) {
  try {
    req.currentUser = await getCurrentUser(req)
    if (req.currentUser && req.headers.authorization) {
      setSessionCookie(req, res, readBearerToken(req))
    }
    next()
  } catch (error) {
    next(error)
  }
}

function requireAuth(req, res, next) {
  if (!req.currentUser) {
    return res.status(401).json({ error: 'Authentication required' })
  }
  return next()
}

function requireAdmin(req, res, next) {
  if (!req.currentUser?.isAdmin) {
    return res.status(403).json({ error: 'Admin access required' })
  }
  return next()
}

function requireUploaderAccess(req, res, next) {
  if (!req.currentUser) {
    return res.status(401).json({ error: 'Authentication required' })
  }
  if (req.currentUser.isAdmin || req.currentUser.whitelisted) {
    return next()
  }
  return res.status(403).json({ error: 'Whitelist approval required' })
}

async function connectMongo() {
  await mongoose.connect(MONGODB_URI)
  console.log('[mongo] Connected to MongoDB at', MONGODB_URI)
}

async function ensureAdminUser() {
  const existingAdmin = await User.findOne({ login: ADMIN_LOGIN }).exec()
  if (existingAdmin) {
    if (!existingAdmin.isAdmin) {
      existingAdmin.isAdmin = true
      existingAdmin.whitelisted = true
      await existingAdmin.save()
    }
    return existingAdmin
  }

  if (typeof ADMIN_PASSWORD !== 'string' || ADMIN_PASSWORD.length < 12) {
    throw new Error('Set ADMIN_PASSWORD to a password of at least 12 characters before first startup')
  }

  return User.create({
    uuid: randomUUID(),
    login: ADMIN_LOGIN,
    name: ADMIN_LOGIN,
    passwordHash: hashPassword(ADMIN_PASSWORD),
    isAdmin: true,
    whitelisted: true,
    favorites: [],
  })
}

async function toMediaItem(item, viewer, authorName) {
  const categories = Array.isArray(item.categories) ? item.categories : []
  let fileModifiedAt = item.fileModifiedAt || null
  try {
    const fileStats = await fsp.stat(getMediaFilePath(item))
    fileModifiedAt = fileModifiedAt || fileStats.mtime
  } catch {
    // Missing files are reported separately by the media file route.
  }

  return {
    id: item.uuid,
    uuid: item.uuid,
    type: item.type,
    extension: item.extension,
    title: item.title,
    categories,
    albumUuid: item.albumUuid || null,
    categoryId: categories[0] || 'uncategorized',
    isPublic: Boolean(item.isPublic),
    src: `/api/media/${item.uuid}/file`,
    thumbnailSrc: item.type === 'image' ? `/api/media/${item.uuid}/thumbnail` : undefined,
    authorUuid: item.authorUuid,
    authorName: authorName || 'Unknown',
    canEdit: canEditMedia(item, viewer),
    createdAt: item.createdAt,
    fileModifiedAt,
    updatedAt: item.updatedAt,
  }
}

async function buildMediaList(viewer) {
  const mediaDocs = await Media.find({}).sort({ createdAt: -1 }).lean().exec()
  const visibleDocs = mediaDocs.filter((item) => canViewMedia(item, viewer))
  const authorUuids = Array.from(new Set(visibleDocs.map((item) => item.authorUuid)))
  const authors = await User.find({ uuid: { $in: authorUuids } })
    .select({ uuid: 1, name: 1, _id: 0 })
    .lean()
    .exec()

  const authorMap = new Map(authors.map((author) => [author.uuid, author.name]))
  const categoryMap = new Map()

  const mappedItems = await Promise.all(visibleDocs.map(async (item) => {
    const categories = Array.isArray(item.categories) ? item.categories : []
    if (categories.length === 0) {
      const fallbackId = 'uncategorized'
      const existing = categoryMap.get(fallbackId) || { id: fallbackId, name: fallbackId, count: 0 }
      existing.count += 1
      categoryMap.set(fallbackId, existing)
    }

    for (const category of categories) {
      const existing = categoryMap.get(category) || { id: category, name: category, count: 0 }
      existing.count += 1
      categoryMap.set(category, existing)
    }

    return toMediaItem(item, viewer, authorMap.get(item.authorUuid))
  }))

  const albumDocs = await Album.find({ uuid: { $in: mappedItems.map((item) => item.albumUuid).filter(Boolean) } })
    .lean()
    .exec()
  const albumMap = new Map(albumDocs.map((album) => [album.uuid, album]))
  const groupedItems = new Map()
  const items = []
  for (const item of mappedItems) {
    if (!item.albumUuid || !albumMap.has(item.albumUuid)) {
      items.push(item)
      continue
    }
    const group = groupedItems.get(item.albumUuid) || []
    group.push(item)
    groupedItems.set(item.albumUuid, group)
  }
  const albums = Array.from(groupedItems, ([uuid, albumItems]) => {
    const album = albumMap.get(uuid)
    const preview = albumItems[Math.floor(Math.random() * albumItems.length)]
    return {
      id: uuid,
      uuid,
      title: album.title,
      authorName: authorMap.get(album.authorUuid) || 'Unknown',
      canEdit: Boolean(viewer && (viewer.isAdmin || viewer.uuid === album.authorUuid)),
      preview,
      items: albumItems,
    }
  })

  return {
    categories: Array.from(categoryMap.values()).sort((a, b) => a.name.localeCompare(b.name)),
    items,
    albums,
  }
}

const storage = multer.diskStorage({
  destination: async (req, file, cb) => {
    try {
      const type = detectMediaType(file)
      if (!type) {
        cb(new Error('Unsupported media type'))
        return
      }

      const dir = getStorageDir(type)
      await ensureDir(dir)
      cb(null, dir)
    } catch (error) {
      cb(error)
    }
  },
  filename: (req, file, cb) => {
    const extension = getExtensionFromName(file.originalname)
    const type = detectMediaType(file)
    if (!extension || !type) {
      cb(new Error('Unsupported media type'))
      return
    }

    const uuid = randomUUID()
    file.generatedMediaUuid = uuid
    req.uploadedFilePaths = [...(req.uploadedFilePaths || []), path.join(getStorageDir(type), `${uuid}.${extension}`)]
    cb(null, `${uuid}.${extension}`)
  },
})

const upload = multer({
  storage,
  limits: { files: 100, fileSize: 1024 * 1024 * 1024 },
})

function forwardRouteErrors(handler) {
  return (req, res, next) => {
    try {
      Promise.resolve(handler(req, res, next)).catch(next)
    } catch (error) {
      next(error)
    }
  }
}

function uploadFiles(req, res, next) {
  upload.array('files', 100)(req, res, async (error) => {
    if (!error) return next()
    await Promise.all((req.uploadedFilePaths || []).map((filePath) => fsp.unlink(filePath).catch(() => {})))
    return next(error)
  })
}

async function validateUploadedFile(file) {
  const extension = getExtensionFromName(file.originalname)
  const type = detectMediaType(file)
  if (type === 'image') {
    const metadata = await sharp(file.path, { limitInputPixels: 100_000_000 }).metadata()
    const compatibleFormats = {
      jpg: ['jpeg'], jpeg: ['jpeg'], png: ['png'], webp: ['webp'], gif: ['gif'],
      bmp: ['bmp'], svg: ['svg'], heic: ['heif'], heif: ['heif'],
    }
    if (!compatibleFormats[extension]?.includes(metadata.format)) {
      throw new Error(`File content does not match its extension: ${file.originalname}`)
    }
    return
  }

  const header = await fsp.open(file.path, 'r')
  try {
    const signature = Buffer.alloc(12)
    const { bytesRead } = await header.read(signature, 0, signature.length, 0)
    const valid = extension === 'webm' || extension === 'mkv'
      ? signature.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
      : extension === 'avi'
        ? signature.toString('ascii', 0, 4) === 'RIFF' && signature.toString('ascii', 8, 12) === 'AVI '
        : ['mp4', 'mov', 'm4v'].includes(extension) && bytesRead >= 8 && signature.toString('ascii', 4, 8) === 'ftyp'
    if (!valid) throw new Error(`File content does not match its extension: ${file.originalname}`)
  } finally {
    await header.close()
  }
}

app.use('/api', attachCurrentUser)

for (const method of ['get', 'post', 'patch', 'delete']) {
  const registerRoute = app[method].bind(app)
  app[method] = (...args) => {
    if (args.length < 2) return registerRoute(...args)
    const [routePath, ...handlers] = args
    return registerRoute(routePath, ...handlers.map(forwardRouteErrors))
  }
}

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: toSafeUser(req.currentUser) })
})

app.post('/api/auth/register', async (req, res) => {
  const { login, password, name } = req.body || {}

  if (!isValidLogin(login)) {
    return res.status(400).json({ error: 'Login must contain 3-64 characters: letters, digits, _ or -' })
  }

  if (typeof password !== 'string' || password.length < 6) {
    return res.status(400).json({ error: 'Password must contain at least 6 characters' })
  }

  const existing = await User.findOne({ login }).exec()
  if (existing) {
    return res.status(409).json({ error: 'User already exists' })
  }

  const user = await User.create({
    uuid: randomUUID(),
    login,
    name: normalizeDisplayName(name, login),
    passwordHash: hashPassword(password),
    isAdmin: false,
    whitelisted: false,
    favorites: [],
  })

  const token = await createAuthToken(user)
  setSessionCookie(req, res, token)
  return res.status(201).json({ token, user: toSafeUser(user) })
})

app.post('/api/auth/login', async (req, res) => {
  const { login, password } = req.body || {}
  if (!isValidLogin(login) || typeof password !== 'string') {
    return res.status(400).json({ error: 'Invalid credentials' })
  }

  const user = await User.findOne({ login }).exec()
  if (!user || !verifyPassword(password, user.passwordHash)) {
    return res.status(401).json({ error: 'Invalid credentials' })
  }

  const token = await createAuthToken(user)
  setSessionCookie(req, res, token)
  return res.json({ token, user: toSafeUser(user) })
})

app.post('/api/auth/logout', requireAuth, async (req, res) => {
  const token = readBearerToken(req)
  if (token) {
    await Session.deleteOne({ tokenHash: hashToken(token) }).exec()
  }
  clearSessionCookie(req, res)
  return res.json({ success: true })
})

app.post('/api/auth/change-password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {}
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
    return res.status(400).json({ error: 'Current and new passwords are required' })
  }
  if (newPassword.length < 6) {
    return res.status(400).json({ error: 'New password must contain at least 6 characters' })
  }
  if (!verifyPassword(currentPassword, req.currentUser.passwordHash)) {
    return res.status(401).json({ error: 'Current password is incorrect' })
  }

  req.currentUser.passwordHash = hashPassword(newPassword)
  await req.currentUser.save()
  await Session.deleteMany({ userUuid: req.currentUser.uuid }).exec()
  clearSessionCookie(req, res)
  return res.json({ success: true })
})

app.get('/api/media', async (req, res) => {
  try {
    const data = await buildMediaList(req.currentUser || null)
    res.json(data)
  } catch (error) {
    console.error('Failed to build media list', error)
    res.status(500).json({ error: 'Failed to build media list' })
  }
})

app.get('/api/media/:mediaUuid', async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store')
  const media = await Media.findOne({ uuid: req.params.mediaUuid }).lean().exec()
  if (!media) return res.status(404).json({ error: 'Media not found' })
  const viewer = req.currentUser || null
  if (!canViewMedia(media, viewer)) return res.status(403).json({ error: 'Access denied' })
  const author = await User.findOne({ uuid: media.authorUuid }).select({ name: 1, _id: 0 }).lean().exec()
  res.json(await toMediaItem(media, viewer, author?.name))
})

app.get('/api/media/:mediaUuid/file', async (req, res) => {
  const media = await Media.findOne({ uuid: req.params.mediaUuid }).lean().exec()
  if (!media) {
    return res.status(404).json({ error: 'Media not found' })
  }

  if (!canViewMedia(media, req.currentUser || null)) {
    return res.status(403).json({ error: 'Access denied' })
  }

  const filePath = getMediaFilePath(media)
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Media file not found on disk' })
  }

  res.setHeader('Cache-Control', 'private, max-age=3600, must-revalidate')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  const safeMimeTypes = {
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', avi: 'video/x-msvideo',
    mkv: 'video/x-matroska', m4v: 'video/mp4', jpg: 'image/jpeg', jpeg: 'image/jpeg',
    png: 'image/png', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', svg: 'image/svg+xml',
    heic: 'image/heic', heif: 'image/heif',
  }
  if (media.extension === 'svg') res.setHeader('Content-Disposition', 'attachment')
  else if (safeMimeTypes[media.extension]) res.type(safeMimeTypes[media.extension])
  else res.setHeader('Content-Disposition', 'attachment')
  return res.sendFile(filePath)
})

app.get('/api/media/:mediaUuid/thumbnail', async (req, res) => {
  const media = await Media.findOne({ uuid: req.params.mediaUuid }).lean().exec()
  if (!media || media.type !== 'image') return res.status(404).json({ error: 'Image not found' })
  if (!canViewMedia(media, req.currentUser || null)) return res.status(403).json({ error: 'Access denied' })
  const filePath = getMediaFilePath(media)
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Media file not found' })
  try {
    const thumbnailPath = await ensureThumbnail(media, filePath)
    res.setHeader('Cache-Control', 'private, max-age=86400, immutable')
    return res.type('image/webp').sendFile(thumbnailPath)
  } catch (error) {
    console.warn(`Thumbnail generation failed for ${media.uuid}:`, error.message)
    return res.status(415).json({ error: 'Image thumbnail could not be generated' })
  }
})

app.get('/api/users/me/favorites', requireAuth, async (req, res) => {
  res.json({ favorites: Array.isArray(req.currentUser.favorites) ? req.currentUser.favorites : [] })
})

app.post('/api/users/me/favorites', requireAuth, async (req, res) => {
  const { favorites } = req.body || {}
  if (!Array.isArray(favorites)) {
    return res.status(400).json({ error: 'favorites must be an array' })
  }

  const normalizedFavorites = favorites
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => value.trim())

  await User.updateOne(
    { uuid: req.currentUser.uuid },
    { $set: { favorites: Array.from(new Set(normalizedFavorites)) } },
  ).exec()

  return res.json({ success: true })
})

app.post('/api/media', requireUploaderAccess, uploadFiles, async (req, res) => {
  const uploadedFiles = req.files || []
  let createdAlbumUuid = null
  if (uploadedFiles.length === 0) {
    return res.status(400).json({ error: 'File is required' })
  }

  try {
    const validations = await Promise.allSettled(uploadedFiles.map(validateUploadedFile))
    const invalidFile = validations.find((validation) => validation.status === 'rejected')
    if (invalidFile?.status === 'rejected') throw invalidFile.reason
    let titles = []
    let categoriesByFile = []
    let fileModifiedDates = []
    try {
      titles = JSON.parse(req.body?.titles || '[]')
      categoriesByFile = JSON.parse(req.body?.categoriesByFile || '[]')
      fileModifiedDates = JSON.parse(req.body?.fileModifiedDates || '[]')
    } catch {
      throw new Error('Invalid media metadata')
    }
    if (!Array.isArray(titles) || !Array.isArray(categoriesByFile) || !Array.isArray(fileModifiedDates)) {
      throw new Error('Titles, categories and file dates must be arrays')
    }
    if (
      titles.length !== uploadedFiles.length ||
      categoriesByFile.length !== uploadedFiles.length ||
      fileModifiedDates.length !== uploadedFiles.length
    ) {
      throw new Error('Metadata must be provided for every selected file')
    }

    const isPublic = parseBoolean(req.body?.isPublic, false)
    const albumTitle = normalizeTitle(req.body?.albumTitle)
    if (req.body?.albumTitle && !albumTitle) throw new Error('Album title is required')
    let album = null
    if (req.body?.albumUuid) {
      album = await Album.findOne({ uuid: req.body.albumUuid }).exec()
      if (!album) throw new Error('Album not found')
      if (!(req.currentUser.isAdmin || req.currentUser.uuid === album.authorUuid)) {
        throw new Error('Editing this album is not allowed')
      }
    } else if (albumTitle) {
      album = await Album.create({ uuid: randomUUID(), title: albumTitle, authorUuid: req.currentUser.uuid })
      createdAlbumUuid = album.uuid
    }
    const records = uploadedFiles.map((file, index) => {
      const type = detectMediaType(file)
      const extension = getExtensionFromName(file.originalname)
      if (!type || !extension || !file.generatedMediaUuid) {
        throw new Error(`Unsupported media type: ${file.originalname}`)
      }

      const title = normalizeTitle(titles[index]) || normalizeTitle(path.parse(file.originalname).name)
      if (!title) {
        throw new Error(`Unable to determine title for ${file.originalname}`)
      }
      const fileDate = Number(fileModifiedDates[index])
      return {
        uuid: file.generatedMediaUuid,
        title,
        type,
        extension,
        categories: parseCategories(categoriesByFile[index]),
        albumUuid: album?.uuid || null,
        isPublic,
        authorUuid: req.currentUser.uuid,
        fileModifiedAt: Number.isFinite(fileDate) && fileDate > 0 ? new Date(fileDate) : null,
      }
    })

    const mediaItems = await Media.insertMany(records)

    return res.status(201).json({
      success: true,
      albumUuid: album?.uuid,
      items: mediaItems.map((media) => ({
        id: media.uuid,
        uuid: media.uuid,
        src: `/api/media/${media.uuid}/file`,
      })),
    })
  } catch (error) {
    await Media.deleteMany({ uuid: { $in: uploadedFiles.map((file) => file.generatedMediaUuid).filter(Boolean) } }).catch(() => {})
    await Promise.all(
      uploadedFiles.map((file) =>
        file.path && fs.existsSync(file.path) ? fsp.unlink(file.path).catch(() => {}) : Promise.resolve(),
      ),
    )
    if (createdAlbumUuid) {
      await Album.deleteOne({ uuid: createdAlbumUuid }).catch(() => {})
    }
    return res.status(400).json({ error: error.message || 'Failed to upload media' })
  }
})

app.post('/api/albums/:albumUuid/items', requireAuth, async (req, res) => {
  const [album, media] = await Promise.all([
    Album.findOne({ uuid: req.params.albumUuid }).exec(),
    Media.findOne({ uuid: req.body?.mediaUuid }).exec(),
  ])
  if (!album || !media) return res.status(404).json({ error: 'Album or media not found' })
  if (!canEditMedia(media, req.currentUser) || !(req.currentUser.isAdmin || req.currentUser.uuid === album.authorUuid)) {
    return res.status(403).json({ error: 'Editing this album and media is not allowed' })
  }
  if (media.albumUuid && media.albumUuid !== album.uuid) {
    return res.status(409).json({ error: 'Media already belongs to another album' })
  }
  media.albumUuid = album.uuid
  await media.save()
  return res.json({ success: true })
})

app.delete('/api/albums/:albumUuid/items/:mediaUuid', requireAuth, async (req, res) => {
  const [album, media] = await Promise.all([
    Album.findOne({ uuid: req.params.albumUuid }).exec(),
    Media.findOne({ uuid: req.params.mediaUuid }).exec(),
  ])
  if (!album || !media) return res.status(404).json({ error: 'Album or media not found' })
  if (!canEditMedia(media, req.currentUser) || !(req.currentUser.isAdmin || req.currentUser.uuid === album.authorUuid)) {
    return res.status(403).json({ error: 'Editing this album and media is not allowed' })
  }
  if (media.albumUuid === album.uuid) {
    media.albumUuid = null
    await media.save()
  }
  if (!(await Media.exists({ albumUuid: album.uuid }))) {
    await Album.deleteOne({ uuid: album.uuid }).exec()
  }
  return res.json({ success: true })
})

app.delete('/api/albums/:albumUuid', requireAuth, async (req, res) => {
  const album = await Album.findOne({ uuid: req.params.albumUuid }).exec()
  if (!album) return res.status(404).json({ error: 'Album not found' })
  if (!(req.currentUser.isAdmin || req.currentUser.uuid === album.authorUuid)) {
    return res.status(403).json({ error: 'Deleting this album is not allowed' })
  }
  const albumMedia = await Media.find({ albumUuid: album.uuid }).exec()
  await Promise.all(albumMedia.map(async (media) => {
    await Media.deleteOne({ uuid: media.uuid }).exec()
    await removeMediaFiles(media)
  }))
  await Album.deleteOne({ uuid: album.uuid }).exec()
  return res.json({ success: true })
})

app.patch('/api/media/:mediaUuid', requireAuth, async (req, res) => {
  const media = await Media.findOne({ uuid: req.params.mediaUuid }).exec()
  if (!media) {
    return res.status(404).json({ error: 'Media not found' })
  }

  if (!canEditMedia(media, req.currentUser)) {
    return res.status(403).json({ error: 'Editing is allowed only for the author or administrator' })
  }

  const title = normalizeTitle(req.body?.title)
  if (!title) {
    return res.status(400).json({ error: 'Title is required' })
  }

  media.title = title
  media.categories = parseCategories(req.body?.categories)
  media.isPublic = parseBoolean(req.body?.isPublic, media.isPublic)
  await media.save()

  return res.json({ success: true })
})

app.delete('/api/media/:mediaUuid', requireAuth, async (req, res) => {
  const media = await Media.findOne({ uuid: req.params.mediaUuid }).exec()
  if (!media) {
    return res.status(404).json({ error: 'Media not found' })
  }

  if (!canEditMedia(media, req.currentUser)) {
    return res.status(403).json({ error: 'Deleting is allowed only for the author or administrator' })
  }

  await Media.deleteOne({ uuid: media.uuid }).exec()
  if (media.albumUuid && !(await Media.exists({ albumUuid: media.albumUuid }))) {
    await Album.deleteOne({ uuid: media.albumUuid }).exec()
  }
  await removeMediaFiles(media)

  return res.json({ success: true })
})

app.post('/api/media/bulk-delete', requireAuth, async (req, res) => {
  const uuids = Array.isArray(req.body?.uuids)
    ? Array.from(new Set(req.body.uuids.filter((uuid) => typeof uuid === 'string')))
    : []
  if (uuids.length === 0) return res.status(400).json({ error: 'Select at least one media item' })
  if (uuids.length > 100) return res.status(400).json({ error: 'Delete at most 100 media items per request' })

  const mediaItems = await Media.find({ uuid: { $in: uuids } }).exec()
  const deletable = mediaItems.filter((media) => canEditMedia(media, req.currentUser))
  const rejected = uuids.filter((uuid) => !deletable.some((media) => media.uuid === uuid))
  const affectedAlbumUuids = new Set(deletable.map((media) => media.albumUuid).filter(Boolean))

  await Promise.all(deletable.map(async (media) => {
    await Media.deleteOne({ uuid: media.uuid }).exec()
    await removeMediaFiles(media)
  }))
  for (const albumUuid of affectedAlbumUuids) {
    if (!(await Media.exists({ albumUuid }))) await Album.deleteOne({ uuid: albumUuid }).exec()
  }

  return res.json({ deleted: deletable.map((media) => media.uuid), rejected })
})

app.get('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
  const query = typeof req.query.search === 'string' ? req.query.search.trim() : ''
  const escapedQuery = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const userFilter = query
    ? {
        $or: [
          { login: { $regex: escapedQuery, $options: 'i' } },
          { name: { $regex: escapedQuery, $options: 'i' } },
        ],
      }
    : {}

  const users = await User.find(userFilter)
    .sort({ whitelisted: 1, createdAt: -1 })
    .limit(50)
    .select({ uuid: 1, login: 1, name: 1, isAdmin: 1, whitelisted: 1, createdAt: 1, updatedAt: 1, _id: 0 })
    .lean()
    .exec()

  res.json({ users })
})

app.patch('/api/admin/users/:userUuid', requireAuth, requireAdmin, async (req, res) => {
  const updates = {}
  if (typeof req.body?.whitelisted !== 'undefined') {
    if (typeof req.body.whitelisted !== 'boolean') {
      return res.status(400).json({ error: 'whitelisted must be a boolean' })
    }
    updates.whitelisted = req.body.whitelisted
  }

  const user = await User.findOneAndUpdate(
    { uuid: req.params.userUuid },
    { $set: updates },
    { new: true },
  )
    .select({ uuid: 1, login: 1, name: 1, isAdmin: 1, whitelisted: 1, createdAt: 1, updatedAt: 1, _id: 0 })
    .lean()
    .exec()

  if (!user) {
    return res.status(404).json({ error: 'User not found' })
  }

  return res.json({ user })
})

if (fs.existsSync(CLIENT_BUILD_DIR)) {
  app.use(express.static(CLIENT_BUILD_DIR))
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) {
      next()
      return
    }
    res.sendFile(path.join(CLIENT_BUILD_DIR, 'index.html'))
  })
}

app.use((error, req, res, next) => {
  console.error(error)
  if (res.headersSent) {
    next(error)
    return
  }
  const status = error instanceof multer.MulterError || error.message === 'Unsupported media type'
    ? 400
    : Number.isInteger(error.status) ? error.status : 500
  res.status(status).json({ error: status < 500 ? error.message : 'Internal server error' })
})

async function start() {
  await ensureDir(VIDEO_STORAGE_DIR)
  await ensureDir(IMAGE_STORAGE_DIR)
  await connectMongo()
  await ensureAdminUser()

  app.listen(PORT, () => {
    console.log(`Media server listening on http://localhost:${PORT}`)
  })
}

void start()
