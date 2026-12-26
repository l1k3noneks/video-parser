import type { VideoParser } from './base'
import { DouyinParser } from './douyin'
import { XParser } from './x'

const parsers: VideoParser[] = [new DouyinParser(), new XParser()]

export function findParser(url: string): VideoParser | undefined {
  return parsers.find((parser) => parser.supports(url))
}
