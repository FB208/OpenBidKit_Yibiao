import type { ContentGenerationOptions, ContentTableRequirement } from './types';

export const defaultContentGenerationOptions: ContentGenerationOptions = {
  imageQuantity: 30,
  useAiImages: false,
  useHtmlImages: true,
  codingImageOptimization: false,
  wordCountRepair: false,
  layoutCheck: false,
  useSingleImageLayout: true,
  useImageTextLayout: true,
  useThreeImagesLayout: true,
  useFourImagesLayout: true,
  tableRequirement: 'heavy',
};

function isContentTableRequirement(value: unknown): value is ContentTableRequirement {
  return value === 'none' || value === 'light' || value === 'moderate' || value === 'heavy';
}

// 统一正文配置边界；已保存的 AI 开关不随模型可用性变化。
export function normalizeContentGenerationOptions(
  options: ContentGenerationOptions | undefined,
  imageModelAvailable: boolean,
): ContentGenerationOptions {
  const fallback = { ...defaultContentGenerationOptions, useAiImages: imageModelAvailable };

  return {
    imageQuantity: options?.imageQuantity ?? fallback.imageQuantity,
    useAiImages: Boolean(options?.useAiImages ?? fallback.useAiImages),
    useHtmlImages: Boolean(options?.useHtmlImages ?? fallback.useHtmlImages),
    codingImageOptimization: Boolean(options?.codingImageOptimization ?? fallback.codingImageOptimization),
    wordCountRepair: Boolean(options?.wordCountRepair ?? fallback.wordCountRepair),
    layoutCheck: Boolean(options?.layoutCheck ?? fallback.layoutCheck),
    useSingleImageLayout: Boolean(options?.useSingleImageLayout ?? fallback.useSingleImageLayout),
    useImageTextLayout: Boolean(options?.useImageTextLayout ?? fallback.useImageTextLayout),
    useThreeImagesLayout: Boolean(options?.useThreeImagesLayout ?? fallback.useThreeImagesLayout),
    useFourImagesLayout: Boolean(options?.useFourImagesLayout ?? fallback.useFourImagesLayout),
    tableRequirement: isContentTableRequirement(options?.tableRequirement) ? options.tableRequirement : fallback.tableRequirement,
  };
}
