# does the replay agree with what the archive recorded live?
import sys; sys.path.insert(0,__file__.rsplit('/',1)[0]); from lib import *
S=sys.argv[1]; x=scored(S); print('scored rows',len(x),x.d.min(),x.d.max()); print(x.groupby([x.d.dt.year,'idx']).size().unstack())
a=pd.read_parquet(S+'/a_cand.pq'); a['d']=pd.to_datetime(a.day); a['exp']=pd.to_datetime(a.exp); m=a.merge(x,on=['d','sym','exp','k','t'],suffixes=('_a',''))
print('archive rows',len(a[(a.dte.between(2,40))]),'matched',len(m))
for n,q in [('stock Aug',m[~m.idx&(m.d<'2026-09-10')]),('stock Sep15+',m[~m.idx&(m.d>'2026-09-10')]),('index',m[m.idx])]:
    print(n,len(q),'conv corr %.2f MAE %.1f bias %.1f | cush corr %.2f MAE %.2f | ltp ratio med %.3f IQR %.3f'%(q.conv.corr(q.conv_a),(q.conv-q.conv_a).abs().mean(),(q.conv-q.conv_a).mean(),q.cush.corr(q.cush_a),(q.cush-q.cush_a).abs().mean(),(q.ltp_a/q.ltp).median(),(q.ltp_a/q.ltp).quantile(.75)-(q.ltp_a/q.ltp).quantile(.25)))
for n,g in [('stock',m[~m.idx&(m.d>'2026-09-10')&m.dte.between(5,20)]),('index',m[m.idx&m.dte.between(7,16)])]:
    c,b,r=(65,1.2,3) if n=='stock' else (40,1.5,2); mp=.15 if n=='stock' else .08
    A=(g.conv_a>=c)&(g.cush_a>=b)&(g.ltp_a/g.spot_a/mp*100>=r)&(g.vol_a>0); B=(g.conv>=c)&(g.cush>=b)&(g.rom>=r); print(n,'archive passes',A.sum(),'replay passes',B.sum(),'both',(A&B).sum())
