// 供读者复核的口径和检索入口。按公开标题与摘要选一条，不从品牌推断市场。
interface ReadingGuide {
  title: string;
  note: string;
  links?: { name: string; url: string }[];
}

export function readingGuide(title: string, summary: string, background = ""): ReadingGuide | null {
  const text = title + "\n" + summary;
  if (/召回/.test(title) || /召回计划|召回范围|启动召回/.test(summary)) {
    const links = [];
    const scope = text + "\n" + background;
    if (/市场监管总局|在华召回|国内召回|在中国(?:大陆|市场)?(?:宣布|启动|实施)?召回/.test(scope)
        && !/(?:不|未|无|排除).{0,8}(?:中国|国内|在华)|(?:中国市场|国内).{0,5}(?:不涉及|不在|未召回)/.test(scope)) {
      links.push({ name: "中国召回范围查询", url: "https://www.samrdprc.org.cn/fzlm/qxqczhfwcx/index.html" });
    }
    if (/美国市场|在美国|美国召回|美国国家公路|NHTSA|美版/i.test(scope)
        && !/(?:不|未|无|排除).{0,8}美国|美国(?:市场)?.{0,5}(?:不涉及|不在|未召回)/.test(scope)) {
      links.push({ name: "美国 NHTSA 召回查询", url: "https://www.nhtsa.gov/recalls" });
    }
    return {
      title: "召回范围",
      note: "同名车型在不同市场的召回范围可能不同。核对公告中的销售地区、生产日期和缺陷批次，单车可用车辆识别代号（VIN）查询。",
      links,
    };
  }
  if (/征求意见|征求.*意见稿/.test(text) && /全国汽标委|全国汽车标准化|国家标准|国标/.test(text)) {
    return {
      title: "标准征求意见",
      note: "反馈截止日只决定何时提交意见。做产品验证时，先按草案分列性能指标、试验条件和判定方法，待正式版本发布后，再核对变动条款和实施日期。",
      links: [{ name: "国家标准检索", url: "https://std.samr.gov.cn/gb/search/gbAdvancedSearch" }],
    };
  }
  if (/新国标|强制性国标|强制性国家标准|国家标准委|\bGB(?:\/T)?\s*\d{4,}/i.test(text)
      || (/国家标准|国标/.test(title) && /工信部|中国|我国|市场监管总局/.test(text))) {
    return {
      title: "标准实施时间",
      note: "按标准号查版本和实施日期，再看过渡条款。新申请车型和已获批车型可能分批执行，部分条款也有单独的生效时间。",
      links: [{ name: "国家标准检索", url: "https://std.samr.gov.cn/gb/search/gbAdvancedSearch" }],
    };
  }
  if (/工信部/.test(text) && /申报图|申报信息|车型申报|新车申报|道路机动车辆生产企业及产品/.test(text)) {
    return {
      title: "车型申报",
      note: "同一车系可能对应多个产品型号。按型号和公告批次对照尺寸、动力与选装项，上市配置和售价另看车企发布的配置表。",
      links: [{ name: "工信部车型公告", url: "https://service.miit-eidc.org.cn/miitxxgk/gonggao/xxgk/index" }],
    };
  }
  if (/财报|业绩快报|业绩预告|季度报告|年报|净利润|毛利率/.test(title)) {
    const links = [];
    if (/A股|沪深|上交所|深交所|沪市|深市|巨潮资讯/i.test(text)) {
      links.push({ name: "沪深公司公告", url: "https://www.cninfo.com.cn/new/commonUrl/pageOfSearch?keywords=&url=disclosure/list/search" });
    }
    if (/港股|港交所|联交所|披露易|H股/i.test(text)) {
      links.push({ name: "港股公司公告", url: "https://www1.hkexnews.hk/search/titlesearch.xhtml?lang=zh" });
    }
    return {
      title: "财报口径",
      note: "先对齐单季和年内累计，再区分集团及汽车业务。比较毛利率时要看业务范围，算单车收入时还要确认收入和销量覆盖同一批业务。",
      links,
    };
  }
  if (/重组计划|破产重整/.test(title)) {
    return {
      title: "重组进度",
      note: "把方案获批、生效和交割分开看。判断对供货的影响时，可单独核对签约主体、在手订单和应付账款的处理安排。",
    };
  }
  if (/进口额|出口额|汽车进口国|汽车出口国/.test(title)) {
    return {
      title: "贸易统计",
      note: "按金额和按辆数排出的名次可能不同。判断当地需求还要对照同期上牌量和库存，留意关税调整前的集中发运。",
    };
  }
  if (/销量|交付量|产销量?|上险量|零售量|批发量|交付.{0,10}[辆台]/.test(title)) {
    return {
      title: "销量口径",
      note: "厂家批发、终端零售、上险和交付记录的是不同环节。做同比时要对齐统计期、品牌范围和市场，特别留意是否包含出口。",
      links: /中汽协|中国汽车工业协会|我国汽车|全国汽车/.test(text)
        ? [{ name: "工信部汽车产销月报", url: "https://www.miit.gov.cn/gxsj/tjfx/zbgy/qc/index.html" }] : [],
    };
  }
  if (/续航|能耗|油耗/.test(title) && /CLTC|WLTP|WLTC|NEDC|EPA|实测/i.test(text)) {
    return {
      title: "测试条件",
      note: "比较同一动力版本和测试工况，区分纯电续航与满油满电综合续航。道路实测还要看气温、平均车速和起止电量。",
    };
  }
  if (/指导价|预售价|权益价|限时价|置换补贴|购车权益|万元起|万起售/.test(title) ||
      /指导价|预售价|购车权益/.test(summary)) {
    return {
      title: "价格口径",
      note: "比较起售价时，先核对入门版的动力和配置是否变化。再把限时抵扣、置换补贴和金融优惠分开，核对截止日与叠加条件。",
    };
  }
  return null;
}
