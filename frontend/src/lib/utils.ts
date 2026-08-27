import { clsx, type ClassValue } from 'clsx';

/**
 * cn — classnames 工具函数。
 * 与参考仓 frontend/src/lib/utils 中的 cn 等价（无 tailwind-merge，按 clsx 原生行为）。
 */
export function cn(...inputs: ClassValue[]): string {
  return clsx(inputs);
}
