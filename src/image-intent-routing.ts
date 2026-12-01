export type ImageIntent = 'CHAT' | 'IMAGE_GENERATE' | 'IMAGE_EDIT' | 'IMAGE_AMBIGUOUS'

const REQUEST_PREFIX = /^(?:(?:请|麻烦)(?:你)?|能不能|可以)?\s*(?:帮我\s*)?/u
const DISCUSSION = /[？?\n\r]|\/生图|\/改图|怎么|如何|在哪|能否|要不要|好不好|好看|要多久|多少钱|额度|扣费|扣积分|收费|需要|适合|更好|教程|提示词|先(?:别|不|聊|讨论|想|说|解释|列)|不用|不必|不要(?:画|生图|生成|改)|别(?:画|给|生成|改)|不想|或者|还是|(?:吗|么|呢)(?:[。！!\s]|$)/u
const EXPLICIT_GENERATE = /^\/生图(?:\s|[：:]|$)/u
const EDIT_ACTION = /(?:加(?:上|到|进|个|一)|添加|改[成为]|换[成为]|变成|去掉|移除|删掉|戴[上一副顶]|穿上)\s*[^，。！、\s]/u
const REFERENCE = /^(?:给|把|将)(?:(?:刚才|刚刚|之前|上次)(?:画的)?[这那]?|[这那上])(?:一)?张(?:图(?:片)?|画)/u
const EDIT_TARGET = /^(?:(?:把|将)(?:背景|画面|构图|配色|色调|光线|文字|耳机|颜色)|给椰椰|把(?:椰椰|你自己)|保持.{1,40}?不变[，,、]\s*(?:把|将))/u
const NUMBERED_EDIT = /^#[0-9a-f]{12}\s+(.+)$/iu
const DRAW = /^(?:给我\s*)?画\s*[：:]?\s*(?![这那]|画|风|法|技|面|质|工|作|得|过|了|的)([^，。！、\s].*)$/u
const DRAW_SUBJECT = /^(?:一[张幅只位个名]\s*[\p{L}\p{N}]|你自己|椰椰|我(?:$|[在和与跟]))/u
const IMAGE_ARTIFACT = /(?:头像|壁纸|海报|插画|封面图|表情包|图像|图片|图|画|照片)(?=$|[，。！、,!.…\s]|吧)/u
const CREATE_IMAGE = /^(?:(?:生成|做)\s*(?:图片|图像)|生图)\s*[：:]\s*\S/u
const ORDER_IMAGE = /^(?:给我\s*)?(?:(?:生成|做)\s*一[张幅]|来\s*(?:一[张幅]|[一两]?个))/u
const UNCLEAR_REQUEST = /^(?:(?:画(?:一张)?图?|改图|换背景|生图)\s*(?:吧|一下)?|(?:处理|调整|弄|做)(?:一下|一张)?\s*(?:(?:刚才)?[这那]张|一张)?图(?:片)?\s*(?:吧)?)[。！!]*$/u

export function routeImageIntent(prompt: string): ImageIntent {
  if (DISCUSSION.test(prompt)) return 'CHAT'

  const body = prompt.replace(REQUEST_PREFIX, '').trim()
  const numbered = NUMBERED_EDIT.exec(body)
  if (numbered) {
    return EDIT_ACTION.test(numbered[1]!) || /^换背景/u.test(numbered[1]!) ? 'IMAGE_EDIT' : 'IMAGE_AMBIGUOUS'
  }
  if (REFERENCE.test(body) || EDIT_TARGET.test(body)) {
    return EDIT_ACTION.test(body) ? 'IMAGE_EDIT' : 'IMAGE_AMBIGUOUS'
  }
  if (UNCLEAR_REQUEST.test(body)) return 'IMAGE_AMBIGUOUS'
  const firstClause = body.split(/[，。,]/u, 1)[0]!
  const subject = DRAW.exec(firstClause)?.[1]
  if (subject && (DRAW_SUBJECT.test(subject) || IMAGE_ARTIFACT.test(subject) || /^(?:帮我|给我)/u.test(prompt))) {
    return 'IMAGE_GENERATE'
  }
  return CREATE_IMAGE.test(body) || (ORDER_IMAGE.test(firstClause) && IMAGE_ARTIFACT.test(firstClause)) ? 'IMAGE_GENERATE' : 'CHAT'
}

export function routeAuthorizedImageGeneration(text: string): 'IMAGE_GENERATE' | 'CHAT' {
  // Older Runtimes use AUTHORIZED for both /生图 and some natural-language requests.
  const body = text.replace(/^(?:@椰椰\s*)+/u, '').trimStart()
  return EXPLICIT_GENERATE.test(body) || routeImageIntent(body) === 'IMAGE_GENERATE' ? 'IMAGE_GENERATE' : 'CHAT'
}
