# Data-soundness checks on the archive (raw JSON extracts), independent of the earlier tools
import sys,pandas as pd,numpy as np
S=sys.argv[1]; pd.set_option('display.width',200); pd.set_option('display.max_rows',200)
c=pd.read_parquet(S+'/a_cand.pq'); sp=pd.read_parquet(S+'/a_spot.pq'); d=pd.read_parquet(S+'/a_disp.pq'); ch=pd.read_parquet(S+'/a_chain.pq')
sp['ist']=pd.to_datetime(sp.asOf)+pd.Timedelta('5h30m')
print('== capture time'); g=sp.groupby(['day','idx']).agg(n=('sym','size'),lo=('ist','min'),hi=('ist','max'),stale=('stale','sum'))
g['late']=g.lo.dt.strftime('%m-%d %H:%M'); g['hi']=g.hi.dt.strftime('%m-%d %H:%M'); print(g[['n','late','hi','stale']].unstack().to_string())
p=sp.pivot(index='day',columns='sym',values='spot'); same=(p==p.shift()).sum(axis=1)/p.notna().sum(axis=1); print('== holiday copies',same[same>.5].round(2).to_dict())
i=c[c.idx]; b=i.groupby(['day','sym','exp']).agg(n=('k','size'),pe=('t',lambda x:(x=='PE').sum()),dte=('dte','first')).reset_index()
print('== index blocks by dte band: share full at 24, share with zero calls')
b['band']=pd.cut(b.dte,[-1,6,16,35,60,400]); print(b.groupby('band',observed=True).apply(lambda x:pd.Series(dict(blocks=len(x),full24=(x.n>=24).mean(),zeroCalls=(x.pe==x.n).mean(),zeroCallsWhenFull=((x.pe==x.n)&(x.n>=24)).sum(),callShare=1-x.pe.sum()/x.n.sum()))).round(2))
b=c[~c.idx].groupby(['day','sym','exp']).agg(n=('k','size'),pe=('t',lambda x:(x=='PE').sum())).reset_index(); print('stocks: full24',(b.n>=24).mean().round(3),'zero calls when full',((b.pe==b.n)&(b.n>=24)).sum(),'of',len(b))
print('== displayed',len(d),d.groupby('t').size().to_dict(),'conv coverage',c.conv.notna().mean())
x=c.copy(); x['sprd']=(x.ask-x.bid)/((x.ask+x.bid)/2); x['ltp_bid']=x.bid/x.ltp-1; x['ltp_ask']=x.ask/x.ltp-1
for n,q in [('stocks gate-ish',x[~x.idx&(x.conv>=65)&(x.cush>=1.2)&x.dte.between(5,20)]),('index gate-ish',x[x.idx&(x.conv>=40)&(x.cush>=1.5)&x.dte.between(7,16)])]:
    q=q[(q.bid>0)&(q.ask>0)]; print(n,len(q),'spread med/75/90',q.sprd.quantile([.5,.75,.9]).round(3).tolist(),'bid vs ltp',q.ltp_bid.quantile([.1,.25,.5]).round(3).tolist(),'ltp med',q.ltp.median())
