import type { VideoParser } from './base'
import { DouyinParser } from './douyin'
import { XParser } from './x'
import { InstagramParser } from './instagram'

const parsers: VideoParser[] = [new DouyinParser(), new XParser(), new InstagramParser()]

export function findParser(url: string): VideoParser | undefined {
  return parsers.find((parser) => parser.supports(url))
}
