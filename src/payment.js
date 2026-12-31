// 支付金额计算
function parseRate(raw) {
  const rate = Number(raw);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error("费率非法");
  }
  return rate;
}

function calc(amount, cfg) {
  return amount * parseRate(cfg.rate);
}

module.exports = { calc };
