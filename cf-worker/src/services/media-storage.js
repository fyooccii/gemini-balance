/**
 * MediaStorageService - 处理媒体内容上传到 R2 存储的服务
 */
export class MediaStorageService {
  constructor(env) {
    this.bucket = env.GEMINI_BUCKET;
    this.publicDomain = env.R2_PUBLIC_DOMAIN || 'https://nano-bucket.fy.js.cn';

    if (!this.bucket) {
      console.warn('GEMINI_BUCKET R2 bucket not configured');
    }

    console.log(
      `MediaStorageService initialized with domain: ${this.publicDomain}`
    );
  }

  /**
   * 上传 inline 数据到 R2 存储
   * @param {Object} inlineData - 包含 mimeType 和 data (base64) 的对象
   * @returns {Promise<string|null>} 返回存储的文件 URL，失败返回 null
   */
  async uploadInlineData(inlineData) {
    if (!this.bucket) {
      console.error('R2 bucket not available for media upload');
      return null;
    }

    if (!inlineData || !inlineData.data || !inlineData.mimeType) {
      console.error('Invalid inline data for upload');
      return null;
    }

    try {
      // 计算文件大小
      const sizeInKB = Math.round((inlineData.data.length * 0.75) / 1024);
      console.log(
        `[Media Upload] Starting - Type: ${inlineData.mimeType}, Size: ${sizeInKB}KB`
      );

      // 生成唯一的存储键
      const key = this.generateKey(inlineData.mimeType);
      console.log(`[Media Upload] Generated key: ${key}`);

      // 解码 base64 数据
      const binaryData = this.base64ToArrayBuffer(inlineData.data);

      // 记录上传开始时间
      const startTime = Date.now();

      // 上传到 R2
      await this.bucket.put(key, binaryData, {
        httpMetadata: {
          contentType: inlineData.mimeType,
          cacheControl: 'public, max-age=31536000', // 1年缓存
        },
        customMetadata: {
          originalMimeType: inlineData.mimeType,
          uploadTime: new Date().toISOString(),
          fileSize: sizeInKB.toString(),
        },
      });

      // 计算上传耗时
      const uploadTime = Date.now() - startTime;
      const uploadedUrl = this.getPublicUrl(key);

      console.log(
        `[Media Upload] Success - Key: ${key}, Time: ${uploadTime}ms, URL: ${uploadedUrl}`
      );

      // 返回公开访问 URL
      return uploadedUrl;
    } catch (error) {
      console.error('Failed to upload media to R2:', error);
      return null;
    }
  }

  /**
   * 生成唯一的存储键
   * @param {string} mimeType - MIME 类型
   * @returns {string} 存储键
   */
  generateKey(mimeType) {
    const now = new Date();
    const date = now.toISOString().split('T')[0]; // YYYY-MM-DD
    const timestamp = now.getTime();
    const random = Math.random().toString(36).substring(2, 8);

    // 从 MIME 类型获取文件扩展名
    const extension = this.getExtensionFromMimeType(mimeType);

    return `media/${date}/${timestamp}-${random}${extension}`;
  }

  /**
   * 从 MIME 类型获取文件扩展名
   * @param {string} mimeType - MIME 类型
   * @returns {string} 文件扩展名
   */
  getExtensionFromMimeType(mimeType) {
    const mimeMap = {
      'image/jpeg': '.jpg',
      'image/png': '.png',
      'image/gif': '.gif',
      'image/webp': '.webp',
      'video/mp4': '.mp4',
      'video/webm': '.webm',
      'audio/mpeg': '.mp3',
      'audio/wav': '.wav',
      'audio/ogg': '.ogg',
      'application/pdf': '.pdf',
      'text/plain': '.txt',
    };

    return mimeMap[mimeType] || '.bin';
  }

  /**
   * 将 base64 字符串转换为 ArrayBuffer
   * @param {string} base64 - base64 编码的字符串
   * @returns {ArrayBuffer} 二进制数据
   */
  base64ToArrayBuffer(base64) {
    const binaryString = atob(base64);
    const bytes = new Uint8Array(binaryString.length);

    for (let i = 0; i < binaryString.length; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }

    return bytes.buffer;
  }

  /**
   * 获取媒体文件的公开访问 URL
   * @param {string} key - 存储键
   * @returns {string} 公开访问 URL
   */
  getPublicUrl(key) {
    // 使用环境变量中配置的域名构建公开访问 URL
    return `${this.publicDomain}/${key}`;
  }

  /**
   * 检查文件大小是否在允许范围内
   * @param {string} base64Data - base64 编码的数据
   * @returns {boolean} 是否在允许范围内
   */
  isValidSize(base64Data) {
    // base64 编码大概比原始数据大 33%
    const estimatedSize = base64Data.length * 0.75;
    const maxSize = 10 * 1024 * 1024; // 10MB

    return estimatedSize <= maxSize;
  }

  /**
   * 处理响应中的所有媒体内容
   * @param {Object} response - Gemini API 响应
   * @returns {Promise<Object>} 处理后的响应
   */
  async processMediaInResponse(response) {
    if (!response || !response.candidates) {
      return response;
    }

    // 深拷贝响应以避免修改原始对象
    const processedResponse = JSON.parse(JSON.stringify(response));

    // 统计媒体内容
    let mediaCount = 0;
    let processedCount = 0;

    for (const candidate of processedResponse.candidates) {
      if (candidate.content && candidate.content.parts) {
        for (const part of candidate.content.parts) {
          if (part.inlineData) {
            mediaCount++;
          }
        }
      }
    }

    if (mediaCount > 0) {
      console.log(
        `[Media Process] Found ${mediaCount} media items in response`
      );
    }

    for (const candidate of processedResponse.candidates) {
      if (candidate.content && candidate.content.parts) {
        for (const part of candidate.content.parts) {
          if (part.inlineData) {
            console.log(
              `[Media Process] Processing item ${
                processedCount + 1
              }/${mediaCount}`
            );
            const success = await this.processInlineData(part, candidate);
            if (success) {
              processedCount++;
            }
          }
        }
      }
    }

    if (mediaCount > 0) {
      console.log(
        `[Media Process] Completed: ${processedCount}/${mediaCount} items successfully uploaded`
      );
    }

    return processedResponse;
  }

  /**
   * 处理单个 inlineData 部分
   * @param {Object} part - 包含 inlineData 的部分
   * @param {Object} candidate - 候选响应对象，用于附加URL到文本
   * @returns {Promise<boolean>} 返回是否处理成功
   */
  async processInlineData(part, candidate) {
    if (!part.inlineData || !this.isValidSize(part.inlineData.data)) {
      console.warn('[Media Process] Skipping: invalid data or size too large');
      return false;
    }

    const uploadedUrl = await this.uploadInlineData(part.inlineData);

    if (uploadedUrl) {
      // 删除 inlineData（已上传到R2）
      delete part.inlineData;

      // 将图片URL附加到文本内容后面
      if (candidate.content && candidate.content.parts) {
        for (const textPart of candidate.content.parts) {
          if (textPart.text) {
            // 在文本后面添加图片URL（使用Markdown格式）
            textPart.text += `\n\n![Image](${uploadedUrl})`;
            console.log(
              `[Media Process] Media URL appended to text: ${uploadedUrl}`
            );
            break; // 只添加到第一个文本部分
          }
        }
      }

      return true;
    } else {
      console.warn(
        '[Media Process] Failed to upload, keeping original inlineData'
      );
      return false;
    }
  }
}
