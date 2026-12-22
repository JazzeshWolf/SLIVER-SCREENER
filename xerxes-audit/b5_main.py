# primary test: the two gates exactly as given, on every year, vs the simplest alternative
import sys; sys.path.insert(0,__file__.rsplit('/',1)[0]); from lib import *
S=sys.argv[1]; x=scored(S); P=Px(S); pd.set_option('display.width',220); pd.set_option('display.max_columns',40)
N={False:650000,True:1700000}; MG={False:18.,True:11.}      # today's typical contract value (Rs) and assumed real margin %
g=np.where(x.idx,(x.conv>=40)&(x.cush>=1.5)&(x.rom>=2)&x.dte.between(7,16),(x.conv>=65)&(x.cush>=1.2)&(x.rom>=3)&x.dte.between(5,20))&(x.vol>0)
def first(E): return E.sort_values('d',kind='stable').drop_duplicates(['sym','exp','k','t'])
R=first(x[g&x.disp]); Ra=first(x[g])
# best strike per name+expiry (what the bot sends): highest conviction first time the card fires
B=R.sort_values(['d','conv'],ascending=[True,False]).drop_duplicates(['sym','exp','t'])
last=pd.Timestamp('2026-12-21')
out={}
for n,E in [('gate',R),('gate_all',Ra),('best',B)]:
    T=simulate(E,P,rules=('take50','hold','take50_stop2','take50_stop3','take50c'),last=last); out[n]=T; T.to_parquet(f'{S}/r_{n}.pq'); print(n,len(T),flush=True)
