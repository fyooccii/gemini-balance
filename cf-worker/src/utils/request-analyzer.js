/**
 * RequestAnalyzer - 根据模型名称判断使用哪个密钥池
 */
export class RequestAnalyzer {
  constructor(env) {
    // 从环境变量解析图文模型列表
    this.imageModels = env.IMAGE_MODELS?.split(',').map(m => m.trim()) || [];
    console.log(
      `RequestAnalyzer initialized with IMAGE_MODELS: ${
        this.imageModels.join(', ') || 'none'
      }`
    );
  }

  /**
   * 根据模型名称判断密钥池类型
   * @param {string} modelName - 模型名称
   * @returns {string} 密钥池类型 ('IMAGE' 或 'DEFAULT')
   */
  getKeyPoolType(modelName) {
    // 仅根据模型名称判断
    if (this.imageModels.includes(modelName)) {
      console.log(`Model ${modelName} matched IMAGE pool`);
      return 'IMAGE';
    }
    return 'DEFAULT';
  }

  /**
   * 检查是否为配置的图文模型
   * @param {string} modelName - 模型名称
   * @returns {boolean} 是否为图文模型
   */
  isImageModel(modelName) {
    return this.imageModels.includes(modelName);
  }
}
